//! Needs PostgreSQL: `docker compose up -d --wait`.

use common::quiz::Question;
use futures::future::join_all;
use library::quizzes::{AddOutcome, Quizzes};
use library::results::{NewResult, QuestionResult, Results};
use library::templates::{Decision, Queued, ReviewTask, Submission, Templates};
use sqlx::PgPool;
use uuid::Uuid;

async fn database() -> PgPool {
    testkit::database(&sqlx::migrate!("../migrate/migrations/library")).await
}

fn questions() -> Vec<Question> {
    vec![Question { text: "?".into(), image_key: None, options: vec!["a".into(), "b".into()], correct_option: 1 }]
}

async fn submit(templates: &Templates, title: &str) -> Uuid {
    submit_as(templates, "author", title).await
}

async fn submit_as(templates: &Templates, host_id: &str, title: &str) -> Uuid {
    let id = Uuid::new_v4();
    let questions = questions();
    let submission = Submission { id, host_id, author_name: "Ala", title, description: "d", questions: &questions };
    assert!(templates.submit(&submission).await.unwrap());
    id
}

async fn publish(templates: &Templates, title: &str) -> Uuid {
    let id = submit(templates, title).await;
    assert_eq!(templates.queue_for_review(id, None).await.unwrap(), Queued::Waiting);
    assert!(templates.mark_published(id).await.unwrap());
    id
}

#[tokio::test]
async fn quiz_limit_holds_under_concurrency() {
    const LIMIT: usize = 3;
    let quizzes = Quizzes::new(database().await);
    let questions = questions();
    // Several rounds, because a missing lock only shows up when two checks overlap.
    for round in 0..20 {
        let host = format!("host-{round}");
        let outcomes = join_all((0..8).map(|_| quizzes.create(&host, "Quiz", &questions, LIMIT as u32))).await;
        let added = outcomes.into_iter().filter(|outcome| matches!(outcome, Ok(AddOutcome::Added(_)))).count();
        assert_eq!(added, LIMIT);
        assert_eq!(quizzes.list(&host).await.unwrap().len(), LIMIT);
    }
}

#[tokio::test]
async fn hosts_only_reach_their_own_quizzes() {
    let quizzes = Quizzes::new(database().await);
    let Ok(AddOutcome::Added(quiz)) = quizzes.create("h", "Quiz", &questions(), 3).await else { panic!() };
    assert!(quizzes.get(quiz.id, "other").await.unwrap().is_none());
    assert!(quizzes.update(quiz.id, "other", "x", &[]).await.unwrap().is_none());
    assert!(!quizzes.delete(quiz.id, "other").await.unwrap());
    assert!(quizzes.delete(quiz.id, "h").await.unwrap());
}

#[tokio::test]
async fn copying_a_template_keeps_its_origin_and_counts() {
    let pool = database().await;
    let (quizzes, templates) = (Quizzes::new(pool.clone()), Templates::new(pool));
    let id = publish(&templates, "Cloud").await;
    let Ok(AddOutcome::Added(quiz)) = quizzes.copy_template("h", id, 1).await else { panic!() };
    assert_eq!(quiz.source_template_id, Some(id));
    assert_eq!(quiz.questions.0, questions());
    assert!(matches!(quizzes.copy_template("h", id, 1).await, Ok(AddOutcome::LimitReached)));
    assert_eq!(templates.published(id).await.unwrap().unwrap().copy_count, 1);
}

#[tokio::test]
async fn unpublished_templates_cannot_be_seen_copied_or_rated() {
    let pool = database().await;
    let (quizzes, templates) = (Quizzes::new(pool.clone()), Templates::new(pool));
    let id = submit(&templates, "Cloud").await;
    assert!(matches!(quizzes.copy_template("h", id, 5).await, Ok(AddOutcome::NoTemplate)));
    assert!(templates.published(id).await.unwrap().is_none());
    assert!(!templates.rate(id, "h", 5).await.unwrap());
    assert!(templates.browse(None).await.unwrap().is_empty());
}

#[tokio::test]
async fn moderation_commands_can_be_repeated() {
    let templates = Templates::new(database().await);
    let id = submit(&templates, "Cloud").await;
    assert!(!templates.mark_published(id).await.unwrap(), "needs a review first");
    for token in ["one", "two"] {
        assert_eq!(
            templates.queue_for_review(id, Some(ReviewTask { attempt: 1, token })).await.unwrap(),
            Queued::Waiting
        );
        assert_eq!(templates.review_token(id).await.unwrap(), Some(Some(token.to_owned())));
    }
    for _ in 0..2 {
        assert!(templates.mark_published(id).await.unwrap());
    }
    assert!(!templates.reject(id, "late failure").await.unwrap(), "published stays published");
    assert!(!templates.return_to_queue(id, 1).await.unwrap());
    assert!(!templates.mark_started(id, 1).await.unwrap());
}

#[tokio::test]
async fn attempts_are_numbered_and_started_submissions_are_not_swept() {
    let pool = database().await;
    let templates = Templates::new(pool.clone());
    let (started, forgotten) = (submit(&templates, "A").await, submit(&templates, "B").await);
    assert!(templates.unstarted().await.unwrap().is_empty(), "too recent");
    sqlx::query("UPDATE templates SET submitted_at = now() - interval '1 hour'").execute(&pool).await.unwrap();
    assert!(templates.mark_started(started, 1).await.unwrap());
    assert!(!templates.mark_started(started, 1).await.unwrap());
    assert!(templates.mark_started(started, 2).await.unwrap());
    assert_eq!(templates.unstarted().await.unwrap(), vec![forgotten]);
}

#[tokio::test]
async fn near_identical_titles_of_other_authors_are_duplicates() {
    let pool = database().await;
    let templates = Templates::new(pool.clone());
    let original = publish(&templates, "Introduction to cloud computing").await;
    let copy = submit_as(&templates, "other", "Introduction to cloud computing!").await;
    let different = submit_as(&templates, "other", "Polish rivers").await;
    let new_version = submit(&templates, "Introduction to cloud computing").await;
    assert_eq!(templates.duplicate_of(copy).await.unwrap(), Some(original));
    assert_eq!(templates.duplicate_of(different).await.unwrap(), None);
    assert_eq!(templates.duplicate_of(new_version).await.unwrap(), None, "authors may publish a new version");
    sqlx::query("UPDATE templates SET host_id = NULL WHERE id = $1").bind(original).execute(&pool).await.unwrap();
    assert_eq!(templates.duplicate_of(copy).await.unwrap(), Some(original), "seeded templates have no host");
}

#[tokio::test]
async fn a_decided_submission_leaves_the_review_queue_unless_nobody_carries_the_decision_out() {
    let pool = database().await;
    let templates = Templates::new(pool.clone());
    let (decided, waiting) = (submit(&templates, "A").await, submit(&templates, "B").await);
    for id in [decided, waiting] {
        assert_eq!(templates.queue_for_review(id, None).await.unwrap(), Queued::Waiting);
    }
    let queue = async || -> Vec<Uuid> {
        templates.review_queue().await.unwrap().into_iter().map(|template| template.id).collect()
    };
    assert_eq!(queue().await, [decided, waiting]);
    assert!(templates.decide(decided, &Decision::Approve).await.unwrap().is_some());
    assert_eq!(queue().await, [waiting]);
    sqlx::query("UPDATE templates SET decided_at = now() - interval '1 hour' WHERE decision IS NOT NULL")
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(queue().await, [decided, waiting]);
}

#[tokio::test]
async fn search_finds_partial_titles_and_treats_wildcards_as_text() {
    let templates = Templates::new(database().await);
    publish(&templates, "Cloud basics").await;
    publish(&templates, "Geography").await;
    let titles = async |search| -> Vec<String> {
        templates.browse(Some(search)).await.unwrap().into_iter().map(|listing| listing.title).collect()
    };
    assert_eq!(titles("cloud").await, ["Cloud basics"]);
    assert!(titles("%").await.is_empty());
}

#[tokio::test]
async fn a_game_is_counted_once_in_template_statistics() {
    let pool = database().await;
    let (templates, results) = (Templates::new(pool.clone()), Results::new(pool));
    let id = publish(&templates, "Cloud").await;
    let result = NewResult {
        game_id: Uuid::new_v4(),
        host_id: "h".into(),
        template_id: Some(id),
        title: "Cloud".into(),
        player_count: 4,
        questions: vec![QuestionResult { text: "?".into(), answers: 4, correct: 1 }],
    };
    assert!(results.record(&result).await.unwrap());
    assert!(!results.record(&result).await.unwrap());
    let listing = &templates.browse(None).await.unwrap()[0];
    assert_eq!((listing.times_played, listing.correct_rate), (1, Some(0.25)));
    assert_eq!(results.list("h").await.unwrap().len(), 1);
}
