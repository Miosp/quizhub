//! Needs DynamoDB Local: `docker compose up -d --wait`.

use std::collections::HashSet;
use std::time::Duration;

use common::settings::Resilience;
use futures::future::join_all;
use game::domain::{Answer, Game, Phase, Player, Question, now_ms};
use game::local_loop;
use game::store::{JoinOutcome, Store};
use uuid::Uuid;

async fn store() -> Store {
    let (client, table) = testkit::game_table().await;
    Store::new(client, table)
}

fn budget() -> Duration {
    Resilience::default().join_retry_budget()
}

fn question(correct_option: u32) -> Question {
    Question { text: "?".into(), image_key: None, options: vec!["a".into(), "b".into()], correct_option }
}

async fn create(store: &Store, max_players: u32, questions: &[Question]) -> Game {
    let mut game = Game {
        id: Uuid::new_v4().to_string(),
        pin: String::new(),
        host_id: "host".into(),
        quiz_id: "quiz".into(),
        source_template_id: None,
        title: "Quiz".into(),
        max_players,
        player_count: 0,
        question_count: questions.len() as u32,
        answer_window_ms: 60_000,
        reveal_ms: 0,
        double_points: false,
        phase: Phase::Lobby,
        question_index: 0,
        phase_started_at: 0,
        phase_ends_at: 0,
        prepared: false,
        start_requested: false,
    };
    store.create(&mut game, questions).await.unwrap();
    game
}

fn player(name: &str) -> Player {
    Player { session_id: Uuid::new_v4().to_string(), nickname: name.into(), score: 0, scored_questions: 0 }
}

async fn answer(store: &Store, game: &Game, index: u32, player: &Player, option: u32) -> bool {
    let now = now_ms();
    let answer = Answer { session_id: player.session_id.clone(), option, answered_at: now, opened_at: now };
    store.submit_answer(&game.id, index, &answer).await.unwrap()
}

#[tokio::test]
async fn join_storm_stops_exactly_at_the_limit() {
    const LIMIT: u32 = 50;
    let store = store().await;
    let game = create(&store, LIMIT, &[question(0)]).await;

    let players: Vec<Player> = (0..4 * LIMIT).map(|i| player(&format!("p{i}"))).collect();
    let outcomes = join_all(players.iter().map(|player| store.join(&game.id, player, budget()))).await;

    let mut joined = HashSet::new();
    let mut rejected = 0;
    for outcome in outcomes {
        match outcome.unwrap() {
            JoinOutcome::Joined(player) => assert!(joined.insert(player.session_id)),
            JoinOutcome::Rejected => rejected += 1,
            other => panic!("unexpected outcome {other:?}"),
        }
    }
    assert_eq!(joined.len() as u32, LIMIT);
    assert_eq!(rejected, 3 * LIMIT);
    assert_eq!(store.game(&game.id).await.unwrap().unwrap().player_count, LIMIT);
    assert_eq!(store.players(&game.id).await.unwrap().len() as u32, LIMIT);
}

#[tokio::test]
async fn rejoining_a_full_game_returns_the_existing_player() {
    let store = store().await;
    let game = create(&store, 1, &[question(0)]).await;
    let first = player("Ala");
    assert_eq!(store.join(&game.id, &first, budget()).await.unwrap(), JoinOutcome::Joined(first.clone()));

    let renamed = Player { nickname: "Ola".into(), ..first.clone() };
    assert_eq!(store.join(&game.id, &renamed, budget()).await.unwrap(), JoinOutcome::AlreadyJoined(first));
    assert_eq!(store.game(&game.id).await.unwrap().unwrap().player_count, 1);
}

#[tokio::test]
async fn joining_a_started_or_missing_game_is_rejected() {
    let store = store().await;
    let game = create(&store, 10, &[question(0)]).await;
    assert!(store.open_question(&game, 0).await.unwrap());
    assert_eq!(store.join(&game.id, &player("late"), budget()).await.unwrap(), JoinOutcome::Rejected);
    assert_eq!(store.join("missing", &player("lost"), budget()).await.unwrap(), JoinOutcome::Rejected);
}

#[tokio::test]
async fn games_are_found_by_pin() {
    let store = store().await;
    let game = create(&store, 10, &[question(0)]).await;
    assert_eq!(store.game_id_by_pin(&game.pin).await.unwrap(), Some(game.id));
    assert_eq!(store.game_id_by_pin("000000").await.unwrap(), None);
}

#[tokio::test]
async fn only_the_first_answer_counts() {
    let store = store().await;
    let game = create(&store, 10, &[question(1)]).await;
    let ala = player("Ala");
    store.join(&game.id, &ala, budget()).await.unwrap();
    assert!(answer(&store, &game, 0, &ala, 0).await);
    assert!(!answer(&store, &game, 0, &ala, 1).await);
    assert_eq!(store.answer(&game.id, 0, &ala.session_id).await.unwrap().unwrap().option, 0);
}

#[tokio::test]
async fn scoring_can_be_repeated() {
    let store = store().await;
    let game = create(&store, 10, &[question(1)]).await;
    let (right, wrong) = (player("right"), player("wrong"));
    for (player, option) in [(&right, 1), (&wrong, 0)] {
        store.join(&game.id, player, budget()).await.unwrap();
        answer(&store, &game, 0, player, option).await;
    }
    for _ in 0..2 {
        store.score_question(&game, 0).await.unwrap();
    }
    assert_eq!(store.player(&game.id, &right.session_id).await.unwrap().unwrap().score, 1000);
    assert_eq!(store.player(&game.id, &wrong.session_id).await.unwrap().unwrap().score, 0);
}

#[tokio::test]
async fn phases_only_move_forward() {
    let store = store().await;
    let game = create(&store, 10, &[question(0), question(0)]).await;
    assert!(!store.open_question(&game, 1).await.unwrap());
    assert!(!store.close_question(&game, 0).await.unwrap());
    assert!(store.open_question(&game, 0).await.unwrap());
    assert!(!store.open_question(&game, 0).await.unwrap());
    assert!(store.close_question(&game, 0).await.unwrap());
    assert!(store.open_question(&game, 1).await.unwrap());
    assert!(store.end(&game.id, Phase::Finished).await.unwrap());
    assert!(!store.end(&game.id, Phase::Aborted).await.unwrap());
}

#[tokio::test]
async fn a_game_starts_once_and_only_after_preparing() {
    let store = store().await;
    let game = create(&store, 10, &[question(0)]).await;
    assert!(store.request_start(&game.id).await.unwrap().is_none());
    assert!(store.mark_prepared(&game.id).await.unwrap());
    assert!(!store.mark_prepared(&game.id).await.unwrap());
    assert!(store.request_start(&game.id).await.unwrap().is_some());
    assert!(store.request_start(&game.id).await.unwrap().is_none());
}

#[tokio::test]
async fn skipping_shortens_every_wait_of_the_loop() {
    let store = store().await;
    let game = create(&store, 10, &[question(0), question(1)]).await;
    assert!(store.skip_phase(&game.id, Phase::Open, 0).await.unwrap().is_none());
    let skipper = async {
        for index in 0..game.question_count {
            while store.skip_phase(&game.id, Phase::Open, index).await.unwrap().is_none() {
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            }
        }
    };
    let (played, ()) = tokio::join!(local_loop::play(&store, &game), skipper);
    played.unwrap();
    assert_eq!(store.game(&game.id).await.unwrap().unwrap().phase, Phase::Finished);
}

#[tokio::test]
async fn a_late_skip_does_not_shorten_the_next_wait() {
    let store = store().await;
    let game = create(&store, 10, &[question(0)]).await;
    let game = Game { reveal_ms: 60_000, ..game };
    assert!(store.open_question(&game, 0).await.unwrap());
    assert!(store.close_question(&game, 0).await.unwrap());
    assert!(store.skip_phase(&game.id, Phase::Open, 0).await.unwrap().is_none());
    assert!(store.skip_phase(&game.id, Phase::Closed, 0).await.unwrap().is_some());
}

#[tokio::test]
async fn repeating_the_same_answer_write_succeeds() {
    let store = store().await;
    let game = create(&store, 10, &[question(0)]).await;
    let answer = Answer { session_id: "s".into(), option: 0, answered_at: 1, opened_at: 1 };
    for _ in 0..2 {
        assert!(store.submit_answer(&game.id, 0, &answer).await.unwrap());
    }
    let changed = Answer { option: 1, ..answer };
    assert!(!store.submit_answer(&game.id, 0, &changed).await.unwrap());
}

#[tokio::test]
async fn results_exist_once_the_game_is_finished() {
    let store = store().await;
    let template = Uuid::new_v4();
    let mut game = create(&store, 10, &[question(1), question(0)]).await;
    game.source_template_id = Some(template.to_string());
    store.create(&mut game, &[question(1), question(0)]).await.unwrap();
    for option in [1, 1, 0] {
        let player = player("p");
        store.join(&game.id, &player, budget()).await.unwrap();
        answer(&store, &game, 0, &player, option).await;
    }
    assert_eq!(store.result(&game.id).await.unwrap(), None);
    assert!(store.end(&game.id, Phase::Finished).await.unwrap());
    let result = store.result(&game.id).await.unwrap().unwrap();
    assert_eq!((result.player_count, result.template_id), (3, Some(template)));
    let questions: Vec<_> = result.questions.iter().map(|question| (question.answers, question.correct)).collect();
    assert_eq!(questions, [(3, 2), (0, 0)]);
    assert_eq!(store.result("missing").await.unwrap(), None);
}

#[tokio::test]
async fn scores_are_complete_when_the_answer_is_revealed() {
    let store = store().await;
    let game = Game { reveal_ms: 60_000, ..create(&store, 10, &[question(1)]).await };
    let ala = player("Ala");
    store.join(&game.id, &ala, budget()).await.unwrap();
    answer(&store, &game, 0, &ala, 1).await;
    let (id, session) = (game.id.clone(), ala.session_id.clone());
    let revealed = async {
        while store.skip_phase(&id, Phase::Open, 0).await.unwrap().is_none() {
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        while store.game(&id).await.unwrap().unwrap().phase != Phase::Closed {
            tokio::time::sleep(std::time::Duration::from_millis(1)).await;
        }
        store.player(&id, &session).await.unwrap().unwrap().scored_questions
    };
    tokio::select! {
        scored = revealed => assert_eq!(scored, 1),
        played = local_loop::play(&store, &game) => panic!("{played:?}"),
    }
}
