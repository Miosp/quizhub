//! Plays through the real services. Needs `docker compose up -d --wait`.

use common::auth::TokenVerifier;
use common::settings::Settings;
use library::quizzes::Quizzes;
use library::results::Results;
use library::templates::Templates;
use reqwest::{Method, StatusCode};
use serde_json::{Value, json};
use testkit::{CLIENT_ID, Issuer, spawn};
use uuid::Uuid;

struct App {
    http: reqwest::Client,
    issuer: Issuer,
    game: String,
    library: String,
    hosts: String,
}

impl App {
    async fn start() -> Self {
        let http = reqwest::Client::new();
        let issuer = Issuer::start().await;
        let verifier = TokenVerifier::new(http.clone(), issuer.url.clone(), issuer.jwks_url(), CLIENT_ID.into());

        let hosts = spawn(hosts::api::router(hosts::api::AppState {
            store: hosts::store::Store::new(testkit::database(&sqlx::migrate!("../migrate/migrations/hosts")).await),
            verifier: verifier.clone(),
            settings: Settings::defaults(),
        }))
        .await;

        let pool = testkit::database(&sqlx::migrate!("../migrate/migrations/library")).await;
        let library = spawn(library::api::router(library::api::AppState {
            quizzes: Quizzes::new(pool.clone()),
            templates: Templates::new(pool.clone()),
            results: Results::new(pool),
            hosts: library::upstream::Hosts::new(http.clone(), Settings::defaults(), hosts.clone()),
            verifier: verifier.clone(),
            workflow: library::workflow::Workflow::Local,
        }))
        .await;

        let upstream =
            game::upstream::Upstream::new(http.clone(), Settings::defaults(), library.clone(), hosts.clone());
        let (client, table) = testkit::game_table().await;
        let game = spawn(game::api::router(game::api::AppState {
            store: game::store::Store::new(client, table),
            verifier,
            settings: Settings::defaults(),
            upstream: upstream.clone(),
            workflow: game::workflow::Workflow::Local { upstream },
        }))
        .await;
        Self { http, issuer, game, library, hosts }
    }

    async fn call(&self, method: Method, url: String, auth: Auth<'_>, body: Value) -> (StatusCode, Value) {
        let request = self.http.request(method, url).json(&body);
        let request = match auth {
            Auth::Host(token) => request.bearer_auth(token),
            Auth::Guest(session) => request.header("x-guest-session", session),
        };
        let response = request.send().await.unwrap();
        (response.status(), response.json().await.unwrap_or(Value::Null))
    }
}

#[derive(Clone, Copy)]
enum Auth<'a> {
    Host(&'a str),
    Guest(&'a str),
}

fn quiz() -> Value {
    json!({ "title": "Cloud", "questions": [{ "text": "?", "options": ["a", "b"], "correctOption": 1 }] })
}

#[tokio::test]
async fn a_game_is_played_from_quiz_to_leaderboard() {
    let app = App::start().await;
    let token = app.issuer.token("host", &[]);
    let host = Auth::Host(&token);

    let (status, quiz) = app.call(Method::POST, format!("{}/quizzes", app.library), host, quiz()).await;
    assert_eq!(status, StatusCode::CREATED);
    let body = json!({ "quizId": quiz["id"] });
    let (status, game) = app.call(Method::POST, format!("{}/games", app.game), host, body).await;
    assert_eq!((status, &game["maxPlayers"]), (StatusCode::CREATED, &json!(50)));
    let url = format!("{}/games/{}", app.game, game["id"].as_str().unwrap());

    let (_, view) = app.call(Method::GET, url.clone(), host, Value::Null).await;
    let pin_url = format!("{}/pins/{}", app.game, view["pin"].as_str().unwrap());
    let session = Uuid::new_v4().to_string();
    let player = Auth::Guest(&session);
    let (_, found) = app.call(Method::GET, pin_url, player, Value::Null).await;
    assert_eq!(found["gameId"], game["id"]);
    let (status, _) = app.call(Method::POST, format!("{url}/players"), player, json!({ "nickname": "Ala" })).await;
    assert_eq!(status, StatusCode::OK);

    let start = |step: &'static str| app.call(Method::POST, format!("{url}/{step}"), host, Value::Null);
    assert_eq!(start("start").await.0, StatusCode::CONFLICT, "must be prepared first");
    assert_eq!(start("prepare").await.0, StatusCode::ACCEPTED);
    assert_eq!(start("start").await.0, StatusCode::ACCEPTED);

    let wait_for = async |phase: &str| loop {
        let (_, state) = app.call(Method::GET, format!("{url}/me"), player, Value::Null).await;
        if state["game"]["phase"] == phase {
            return state;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    };
    let state = wait_for("open").await;
    assert_eq!(state["game"]["question"]["correctOption"], Value::Null, "the answer stays hidden while open");

    let answer = json!({ "questionIndex": 0, "option": 1 });
    let answers = format!("{url}/answers");
    let (status, _) = app.call(Method::POST, answers.clone(), player, answer.clone()).await;
    assert_eq!(status, StatusCode::ACCEPTED);
    let (status, body) = app.call(Method::POST, answers.clone(), player, answer.clone()).await;
    assert_eq!((status, &body["error"]), (StatusCode::CONFLICT, &json!("already_answered")));

    let skip = |phase: &'static str| {
        let body = json!({ "phase": phase, "questionIndex": 0 });
        app.call(Method::POST, format!("{url}/skip"), host, body)
    };
    assert_eq!(skip("open").await.0, StatusCode::ACCEPTED);
    let state = wait_for("closed").await;
    assert_eq!(state["game"]["question"]["correctOption"], 1);
    let (_, view) = app.call(Method::GET, url.clone(), host, Value::Null).await;
    assert_eq!(view["distribution"], json!([0, 1]));
    let (status, body) = app.call(Method::POST, answers, player, answer).await;
    assert_eq!((status, &body["error"]), (StatusCode::CONFLICT, &json!("question_closed")));

    assert_eq!(skip("open").await.0, StatusCode::CONFLICT, "that wait is over");
    assert_eq!(skip("closed").await.0, StatusCode::ACCEPTED);
    wait_for("finished").await;
    let (_, view) = app.call(Method::GET, url, host, Value::Null).await;
    assert_eq!(view["leaderboard"][0]["nickname"], "Ala");
    assert!(view["leaderboard"][0]["score"].as_u64().unwrap() > 500);

    let results = format!("{}/results", app.library);
    let history = loop {
        let (_, history) = app.call(Method::GET, results.clone(), host, Value::Null).await;
        if history != json!([]) {
            break history;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    };
    assert_eq!(history[0]["gameId"], game["id"]);
    assert_eq!(history[0]["questions"], json!([{ "text": "?", "answers": 1, "correct": 1 }]));
    let forged =
        json!({ "gameId": Uuid::new_v4(), "hostId": "other", "title": "t", "playerCount": 0, "questions": [] });
    assert_eq!(app.call(Method::POST, results, host, forged).await.0, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn a_template_is_moderated_and_copied() {
    let app = App::start().await;
    let (author, admin) = (app.issuer.token("author", &[]), app.issuer.token("admin", &["admin"]));
    let (author, admin) = (Auth::Host(&author), Auth::Host(&admin));
    let library = &app.library;

    let name = json!({ "displayName": "Ala" });
    app.call(Method::PUT, format!("{}/me", app.hosts), author, name).await;
    let (_, quiz) = app.call(Method::POST, format!("{library}/quizzes"), author, quiz()).await;
    let publish = format!("{library}/quizzes/{}/publish", quiz["id"].as_str().unwrap());
    let description = || json!({ "description": "d", "submissionId": Uuid::new_v4() });
    let first = description();
    let (status, submission) = app.call(Method::POST, publish.clone(), author, first.clone()).await;
    assert_eq!(status, StatusCode::ACCEPTED);
    for _ in 0..3 {
        let (status, _) = app.call(Method::POST, publish.clone(), author, first.clone()).await;
        assert_eq!(status, StatusCode::ACCEPTED, "a retry costs no quota");
    }
    let review = format!("{library}/moderation/{}", submission["id"].as_str().unwrap());

    let approve = json!({ "decision": "approve" });
    let (status, _) = app.call(Method::POST, review.clone(), author, approve.clone()).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (_, queue) = app.call(Method::GET, format!("{library}/moderation"), admin, Value::Null).await;
    assert_eq!(queue[0]["authorName"], "Ala");
    let (status, _) = app.call(Method::POST, review, admin, approve).await;
    assert_eq!(status, StatusCode::NO_CONTENT);

    let template = format!("{library}/templates/{}", submission["id"].as_str().unwrap());
    let (_, preview) = app.call(Method::GET, template, Auth::Guest(""), Value::Null).await;
    assert_eq!(preview["questions"][0]["options"], json!(["a", "b"]));
    assert_eq!(preview["questions"][0]["correctOption"], Value::Null, "answers stay private");

    let copy = format!("{library}/templates/{}/copy", submission["id"].as_str().unwrap());
    let (status, copied) = app.call(Method::POST, copy, admin, Value::Null).await;
    assert_eq!((status, &copied["sourceTemplateId"]), (StatusCode::CREATED, &submission["id"]));

    for expected in [StatusCode::ACCEPTED, StatusCode::ACCEPTED, StatusCode::CONFLICT] {
        let (status, _) = app.call(Method::POST, publish.clone(), author, description()).await;
        assert_eq!(status, expected, "the free plan publishes three times a month");
    }
}

#[tokio::test]
async fn bad_tokens_and_foreign_games_are_refused() {
    let app = App::start().await;
    let url = format!("{}/me", app.hosts);
    let other_issuer = Issuer::start().await;
    let refused = [
        "not-a-token".to_owned(),
        other_issuer.token_with("h", &[], json!({ "iss": app.issuer.url })),
        app.issuer.token_with("h", &[], json!({ "iss": "https://elsewhere" })),
        app.issuer.token_with("h", &[], json!({ "exp": 1 })),
        app.issuer.token_with("h", &[], json!({ "token_use": "id" })),
        app.issuer.token_with("h", &[], json!({ "client_id": "other" })),
    ];
    for token in &refused {
        let (status, _) = app.call(Method::GET, url.clone(), Auth::Host(token), Value::Null).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{token}");
    }

    let (owner, stranger) = (app.issuer.token("owner", &[]), app.issuer.token("stranger", &[]));
    let (_, quiz) = app.call(Method::POST, format!("{}/quizzes", app.library), Auth::Host(&owner), quiz()).await;
    let body = json!({ "quizId": quiz["id"] });
    let games = format!("{}/games", app.game);
    let (status, _) = app.call(Method::POST, games.clone(), Auth::Host(&stranger), body.clone()).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "someone else's quiz");
    let (_, game) = app.call(Method::POST, games.clone(), Auth::Host(&owner), body).await;
    let view = format!("{games}/{}", game["id"].as_str().unwrap());
    let (status, _) = app.call(Method::GET, view, Auth::Host(&stranger), Value::Null).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
}
