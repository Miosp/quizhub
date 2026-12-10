//! Needs DynamoDB Local: `docker compose up -d --wait`.

use std::io::Cursor;

use aws_sdk_backup::operation::put_restore_validation_result::PutRestoreValidationResultOutput;
use aws_sdk_backup::types::RestoreValidationStatus;
use aws_sdk_dynamodb::operation::scan::ScanError;
use aws_sdk_dynamodb::types::AttributeValue;
use aws_sdk_dynamodb::types::error::ProvisionedThroughputExceededException;
use aws_sdk_rekognition::operation::detect_moderation_labels::DetectModerationLabelsOutput;
use aws_sdk_rekognition::types::ModerationLabel;
use aws_sdk_s3::operation::copy_object::CopyObjectOutput;
use aws_sdk_s3::operation::delete_objects::DeleteObjectsOutput;
use aws_sdk_s3::operation::get_object::GetObjectOutput;
use aws_sdk_s3::operation::head_object::{HeadObjectError, HeadObjectOutput};
use aws_sdk_s3::operation::list_objects_v2::ListObjectsV2Output;
use aws_sdk_s3::operation::put_object::PutObjectOutput;
use aws_sdk_s3::primitives::ByteStream;
use aws_sdk_s3::types::error::NotFound;
use aws_sdk_s3::types::{Error as S3Error, Object};
use aws_sdk_sqs::operation::send_message::SendMessageOutput;
use aws_smithy_mocks::{Rule, RuleMode, mock, mock_client};
use common::settings::Resilience;
use game::domain::{Answer, Game, Phase, Player, Question};
use game::store::Store;
use image::{DynamicImage, ImageFormat, Rgba, RgbaImage};
use lambdas::game::{record_result, score_round};
use lambdas::image::{resize, resize_upload};
use lambdas::media::{copy_to_public, delete_public};
use lambdas::moderation::{Verdict, check_images, check_texts};
use lambdas::restore::validate;
use lambdas::{Event, activity, diagnostic};
use serde_json::{Value, json};
use uuid::Uuid;

const BUCKET: &str = "media";

fn s3(rules: &[&Rule]) -> aws_sdk_s3::Client {
    mock_client!(aws_sdk_s3, RuleMode::MatchAny, rules)
}

fn input<T: serde::de::DeserializeOwned>(value: Value) -> T {
    serde_json::from_value(value).unwrap()
}

async fn game() -> (Store, Game, Player) {
    let (client, table) = testkit::game_table().await;
    let store = Store::new(client, table);
    let mut game = Game {
        id: Uuid::new_v4().to_string(),
        pin: String::new(),
        host_id: "host".into(),
        quiz_id: "quiz".into(),
        source_template_id: None,
        title: "Quiz".into(),
        max_players: 10,
        player_count: 0,
        question_count: 1,
        answer_window_ms: 1000,
        reveal_ms: 0,
        double_points: false,
        phase: Phase::Lobby,
        question_index: 0,
        phase_started_at: 0,
        phase_ends_at: 0,
        prepared: false,
        start_requested: false,
    };
    let question =
        Question { text: "?".into(), image_key: None, options: vec!["a".into(), "b".into()], correct_option: 1 };
    store.create(&mut game, &[question]).await.unwrap();
    let player = Player { session_id: "s".into(), nickname: "Ala".into(), score: 0, scored_questions: 0 };
    store.join(&game.id, &player, Resilience::default().join_retry_budget()).await.unwrap();
    let answer = Answer { session_id: "s".into(), option: 1, answered_at: 0, opened_at: 0 };
    assert!(store.submit_answer(&game.id, 0, &answer).await.unwrap());
    (store, game, player)
}

#[tokio::test]
async fn a_round_is_scored_once() {
    let (store, game, player) = game().await;
    for _ in 0..2 {
        let round = input(json!({ "gameId": game.id, "questionIndex": 0 }));
        assert_eq!(score_round(&store, round).await.unwrap(), json!({}));
    }
    assert_eq!(store.player(&game.id, &player.session_id).await.unwrap().unwrap().score, 1000);
}

#[tokio::test]
async fn only_finished_games_are_sent_to_the_library() {
    let (store, game, _) = game().await;
    let expected = json!({ "command": "RecordResult", "payload": {
        "gameId": game.id, "hostId": "host", "templateId": null, "title": "Quiz", "playerCount": 1,
        "questions": [{ "text": "?", "answers": 1, "correct": 1 }],
    }});
    let send = mock!(aws_sdk_sqs::Client::send_message)
        .match_requests(move |request| {
            serde_json::from_str::<Value>(request.message_body().unwrap()).unwrap() == expected
        })
        .then_output(|| SendMessageOutput::builder().build());
    let queue = mock_client!(aws_sdk_sqs, RuleMode::MatchAny, &[&send]);
    let finished =
        || input::<Event<_>>(json!({ "detail": { "gameId": game.id }, "detail-type": "GameFinished" })).detail;
    record_result(&store, &queue, "queue", finished()).await.unwrap();
    assert_eq!(send.num_calls(), 0);
    store.end(&game.id, Phase::Finished).await.unwrap();
    record_result(&store, &queue, "queue", finished()).await.unwrap();
    assert_eq!(send.num_calls(), 1);
}

fn png(width: u32, height: u32) -> Vec<u8> {
    let mut output = Cursor::new(Vec::new());
    let image = DynamicImage::from(RgbaImage::from_pixel(width, height, Rgba([0, 0, 0, 0])));
    image.write_to(&mut output, ImageFormat::Png).unwrap();
    output.into_inner()
}

#[test]
fn images_shrink_to_a_flat_jpeg() {
    let resized = image::load_from_memory_with_format(&resize(&png(2560, 1000)).unwrap(), ImageFormat::Jpeg).unwrap();
    assert_eq!((resized.width(), resized.height()), (1280, 500));
    assert_eq!(resized.to_rgb8().get_pixel(0, 0).0, [255; 3], "transparent parts become white");
    let small = image::load_from_memory(&resize(&png(20, 10)).unwrap()).unwrap();
    assert_eq!((small.width(), small.height()), (20, 10));
    assert!(resize(b"not an image").is_err());
    assert!(resize(&png(10_001, 1)).is_err());
}

#[tokio::test]
async fn uploads_are_written_below_resized_and_unusable_ones_skipped() {
    let event = |key: &str| input::<Event<_>>(json!({ "detail": { "object": { "key": key } } })).detail;
    let put = mock!(aws_sdk_s3::Client::put_object)
        .match_requests(|request| request.key() == Some("resized/u/a.png.jpg"))
        .then_output(|| PutObjectOutput::builder().build());
    for (key, body, length, written) in [
        ("uploads/u/a.png", png(4, 4), 100, 1),
        ("uploads/u/a.png", b"text".to_vec(), 4, 0),
        ("uploads/u/a.png", png(4, 4), 100_000_000, 0),
        ("resized/u/a.png", png(4, 4), 100, 0),
        ("uploads/../a", png(4, 4), 100, 0),
    ] {
        let get = mock!(aws_sdk_s3::Client::get_object).then_output(move || {
            GetObjectOutput::builder().content_length(length).body(ByteStream::from(body.clone())).build()
        });
        let before = put.num_calls();
        resize_upload(&s3(&[&get, &put]), BUCKET, event(key)).await.unwrap();
        assert_eq!(put.num_calls() - before, written, "{key}");
    }
}

#[test]
fn banned_words_are_found_whole_or_as_polish_stems() {
    let check = |text: &str| check_texts(&["Cloud".into(), text.into()]);
    assert!(check("Scunthorpe, shitake i kuropatwa").ok);
    for text in ["What the FUCK?", "Kurwy", "jebać"] {
        assert!(!check(text).ok, "{text}");
    }
    assert_eq!(check("shit, shit").reasons, ["banned word: shit"]);
}

#[tokio::test]
async fn unsafe_images_are_reported_and_missing_ones_retried() {
    let keys = ["resized/a.jpg".to_owned()];
    let found = mock!(aws_sdk_s3::Client::head_object).then_output(|| HeadObjectOutput::builder().build());
    let missing =
        mock!(aws_sdk_s3::Client::head_object).then_error(|| HeadObjectError::NotFound(NotFound::builder().build()));
    let labels = |labels: &'static [&str]| {
        let rule = mock!(aws_sdk_rekognition::Client::detect_moderation_labels).then_output(move || {
            let labels = labels.iter().map(|name| ModerationLabel::builder().name(*name).build()).collect();
            DetectModerationLabelsOutput::builder().set_moderation_labels(Some(labels)).build()
        });
        mock_client!(aws_sdk_rekognition, RuleMode::MatchAny, &[&rule])
    };
    let verdict = check_images(&s3(&[&found]), &labels(&[]), BUCKET, &keys).await.unwrap();
    assert_eq!(verdict, Verdict { ok: true, reasons: vec![] });
    let verdict = check_images(&s3(&[&found]), &labels(&["Violence"]), BUCKET, &keys).await.unwrap();
    assert_eq!(verdict, Verdict { ok: false, reasons: vec!["image resized/a.jpg: Violence".into()] });
    let error = check_images(&s3(&[&missing]), &labels(&[]), BUCKET, &keys).await.unwrap_err();
    assert_eq!(diagnostic(error).error_type, "NotReady");
    let error = check_images(&s3(&[&found]), &labels(&[]), BUCKET, &["uploads/a".into()]).await.unwrap_err();
    assert_eq!(diagnostic(error).error_type, "HandlerError");
}

#[tokio::test]
async fn media_is_copied_below_its_template_only() {
    let template = Uuid::new_v4();
    let copy = mock!(aws_sdk_s3::Client::copy_object)
        .match_requests(move |request| {
            request.copy_source() == Some("media/resized/u/a.jpg")
                && request.key() == Some(&format!("public/{template}/u/a.jpg"))
        })
        .then_output(|| CopyObjectOutput::builder().build());
    let copies = |key: &str| input(json!({ "templateId": template, "imageKeys": [key] }));
    copy_to_public(&s3(&[&copy]), BUCKET, copies("resized/u/a.jpg")).await.unwrap();
    assert!(copy_to_public(&s3(&[&copy]), BUCKET, copies("uploads/u/a.jpg")).await.is_err());
    assert_eq!(copy.num_calls(), 1);
}

#[tokio::test]
async fn every_page_of_public_media_is_deleted() {
    let template = Uuid::new_v4();
    let page = |key: &str, next: Option<&str>| {
        let object = Object::builder().key(key).build();
        let next = next.map(str::to_owned);
        ListObjectsV2Output::builder()
            .is_truncated(next.is_some())
            .set_next_continuation_token(next)
            .contents(object)
            .build()
    };
    let list = mock!(aws_sdk_s3::Client::list_objects_v2)
        .match_requests(move |request| request.prefix() == Some(&format!("public/{template}/")))
        .sequence()
        .output(move || page("a", Some("next")))
        .output(move || page("b", None))
        .output(|| ListObjectsV2Output::builder().build())
        .build();
    let delete = mock!(aws_sdk_s3::Client::delete_objects)
        .sequence()
        .output(|| DeleteObjectsOutput::builder().build())
        .times(2)
        .output(|| DeleteObjectsOutput::builder().errors(S3Error::builder().code("AccessDenied").build()).build())
        .build();
    let removal = || input(json!({ "templateId": template }));
    let client = s3(&[&list, &delete]);
    delete_public(&client, BUCKET, removal()).await.unwrap();
    assert_eq!(delete.num_calls(), 2);
    delete_public(&client, BUCKET, removal()).await.unwrap();
    assert_eq!(delete.num_calls(), 2, "nothing is left");
}

#[tokio::test]
async fn objects_that_cannot_be_deleted_fail_the_removal() {
    let list = mock!(aws_sdk_s3::Client::list_objects_v2)
        .then_output(|| ListObjectsV2Output::builder().contents(Object::builder().key("a").build()).build());
    let delete = mock!(aws_sdk_s3::Client::delete_objects)
        .then_output(|| DeleteObjectsOutput::builder().errors(S3Error::builder().code("AccessDenied").build()).build());
    let removal = input(json!({ "templateId": Uuid::new_v4() }));
    assert!(delete_public(&s3(&[&list, &delete]), BUCKET, removal).await.is_err());
}

#[tokio::test]
async fn a_repeated_event_is_logged_once() {
    let (client, table) = testkit::game_table().await;
    for _ in 0..2 {
        let event = input(json!({
            "version": "0", "id": "e1", "time": "2026-12-01T10:00:00Z", "source": "aws.ecs",
            "detail-type": "ECS Task State Change", "detail": { "lastStatus": "RUNNING" },
        }));
        activity::log(&client, &table, event).await.unwrap();
    }
    let items = client.scan().table_name(&table).send().await.unwrap().items.unwrap();
    let [item] = items.as_slice() else { panic!("{items:?}") };
    let text = |name: &str| item[name].as_s().unwrap().as_str();
    assert_eq!((text("pk"), text("sk")), ("ACTIVITY#2026-12-01", "2026-12-01T10:00:00.000Z#e1"));
    assert_eq!((text("source"), text("detailType")), ("aws.ecs", "ECS Task State Change"));
    assert_eq!(text("detail"), r#"{"lastStatus":"RUNNING"}"#);
    assert_eq!(item["ttl"], AttributeValue::N("1796724000".into()));
}

#[tokio::test]
async fn restore_tests_are_judged_by_the_restored_table() {
    let (client, filled) = testkit::game_table().await;
    let (_, empty) = testkit::game_table().await;
    let key = |name: &str| (name.to_owned(), AttributeValue::S("x".into()));
    let item = [key("pk"), key("sk")].into();
    client.put_item().table_name(&filled).set_item(Some(item)).send().await.unwrap();

    use RestoreValidationStatus::{Failed, Successful};
    let missing = "missing".to_owned();
    for (restored, source, expected) in [
        (&filled, &filled, Successful),
        (&empty, &filled, Failed),
        (&empty, &empty, Successful),
        (&missing, &filled, Failed),
    ] {
        let status = expected.clone();
        let put = mock!(aws_sdk_backup::Client::put_restore_validation_result)
            .match_requests(move |request| {
                request.restore_job_id() == Some("job") && request.validation_status() == Some(&status)
            })
            .then_output(|| PutRestoreValidationResultOutput::builder().build());
        let backup = mock_client!(aws_sdk_backup, RuleMode::MatchAny, &[&put]);
        let arn = |table: &str| format!("arn:aws:dynamodb:eu-central-1:1:table/{table}");
        let mut job = json!({
            "restoreJobId": "job", "resourceType": "DynamoDB", "status": "COMPLETED",
            "createdResourceArn": arn(restored), "sourceResourceArn": arn(source),
        });
        validate(&client, &backup, input(job.clone())).await.unwrap();
        assert_eq!(put.num_calls(), 0, "not a restore test");
        job["restoreTestingPlanArn"] = json!("plan");
        validate(&client, &backup, input(job)).await.unwrap();
        assert_eq!(put.num_calls(), 1, "{restored} from {source}");
    }
}

#[tokio::test]
async fn a_restore_test_is_not_failed_by_a_temporary_error() {
    let scan = mock!(aws_sdk_dynamodb::Client::scan).then_error(|| {
        ScanError::ProvisionedThroughputExceededException(
            ProvisionedThroughputExceededException::builder().message("").build(),
        )
    });
    let dynamodb = mock_client!(aws_sdk_dynamodb, RuleMode::MatchAny, &[&scan]);
    let put = mock!(aws_sdk_backup::Client::put_restore_validation_result)
        .then_output(|| PutRestoreValidationResultOutput::builder().build());
    let backup = mock_client!(aws_sdk_backup, RuleMode::MatchAny, &[&put]);
    let job = json!({
        "restoreJobId": "job", "resourceType": "DynamoDB", "status": "COMPLETED",
        "createdResourceArn": "arn:aws:dynamodb:eu-central-1:1:table/awsbackup-restore-test-a",
    });
    assert!(validate(&dynamodb, &backup, input(job)).await.is_err());
    assert_eq!(put.num_calls(), 0);
}
