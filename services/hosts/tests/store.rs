//! Needs PostgreSQL: `docker compose up -d --wait`.

use futures::future::join_all;
use hosts::store::Store;
use uuid::Uuid;

async fn store() -> Store {
    Store::new(testkit::database(&sqlx::migrate!("../migrate/migrations/hosts")).await)
}

#[tokio::test]
async fn profiles_are_created_once() {
    let store = store().await;
    assert_eq!(store.profile("h").await.unwrap().plan, "free");
    store.rename("h", "Ala").await.unwrap();
    assert!(store.set_plan("h", "pro").await.unwrap());
    let profile = store.profile("h").await.unwrap();
    assert_eq!((profile.display_name.as_str(), profile.plan.as_str()), ("Ala", "pro"));
    assert!(!store.set_plan("missing", "pro").await.unwrap());
}

#[tokio::test]
async fn publish_quota_holds_under_concurrency() {
    const QUOTA: u32 = 3;
    let store = store().await;
    store.profile("h").await.unwrap();
    let ids: Vec<Uuid> = (0..8).map(|_| Uuid::new_v4()).collect();
    let allowed = join_all(ids.iter().map(|id| store.use_publish_quota("h", *id, QUOTA))).await;
    let allowed: Vec<bool> = allowed.into_iter().map(Result::unwrap).collect();
    assert_eq!(allowed.iter().filter(|allowed| **allowed).count() as u32, QUOTA);

    let counted = ids[allowed.iter().position(|allowed| *allowed).unwrap()];
    assert!(store.use_publish_quota("h", counted, QUOTA).await.unwrap());
}
