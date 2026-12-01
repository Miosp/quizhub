//! Result of a finished game, as exchanged between services.

use serde::{Deserialize, Serialize};
use uuid::Uuid;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuestionResult {
    pub text: String,
    pub answers: i64,
    pub correct: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NewResult {
    pub game_id: Uuid,
    pub host_id: String,
    pub template_id: Option<Uuid>,
    pub title: String,
    pub player_count: i32,
    pub questions: Vec<QuestionResult>,
}
