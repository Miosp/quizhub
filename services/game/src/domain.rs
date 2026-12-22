//! Game rules, independent of storage.

use std::time::{Duration, SystemTime, UNIX_EPOCH};

use common::error::ApiError;
use common::moderation::banned_words;
pub use common::quiz::Question;
use serde::{Deserialize, Serialize};

pub const MAX_NICKNAME_LENGTH: usize = 20;
/// Zero-width characters that join letters or parts of an emoji; at the edge of a nickname they join nothing.
const JOINERS: [char; 2] = ['\u{200C}', '\u{200D}'];
const BASE_POINTS: u64 = 500;
const SPEED_POINTS: u64 = 500;

pub fn now_ms() -> u64 {
    let elapsed = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or(Duration::ZERO);
    u64::try_from(elapsed.as_millis()).unwrap_or(u64::MAX)
}

/// Stored as a string because the game workflow writes phases to DynamoDB directly.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Phase {
    Lobby,
    /// The current question accepts answers until `phase_ends_at`.
    Open,
    /// The answer to the current question is shown until `phase_ends_at`.
    Closed,
    Finished,
    Aborted,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Game {
    pub id: String,
    pub pin: String,
    pub host_id: String,
    pub quiz_id: String,
    pub source_template_id: Option<String>,
    pub title: String,
    pub max_players: u32,
    pub player_count: u32,
    pub question_count: u32,
    pub answer_window_ms: u64,
    pub reveal_ms: u64,
    pub double_points: bool,
    pub phase: Phase,
    pub question_index: u32,
    #[serde(default)]
    pub phase_started_at: u64,
    #[serde(default)]
    pub phase_ends_at: u64,
    #[serde(default)]
    pub prepared: bool,
    /// Never stored with the game, because its absence is what allows a start.
    #[serde(default, skip_serializing)]
    pub start_requested: bool,
}

impl Game {
    pub fn check_host(&self, host_id: &str) -> Result<(), ApiError> {
        if self.host_id == host_id { Ok(()) } else { Err(ApiError::Forbidden("not your game".into())) }
    }

    pub fn accepts_answer(&self, question_index: u32, now: u64) -> bool {
        self.phase == Phase::Open && self.question_index == question_index && now <= self.phase_ends_at
    }

    /// Points for one answer. Faster correct answers earn more.
    pub fn points(&self, question: &Question, answer: &Answer) -> u64 {
        let deadline = answer.opened_at + self.answer_window_ms;
        if answer.option != question.correct_option || answer.answered_at > deadline {
            return 0;
        }
        let remaining = deadline - answer.answered_at;
        let speed = SPEED_POINTS * remaining.min(self.answer_window_ms) / self.answer_window_ms.max(1);
        let points = BASE_POINTS + speed;
        if self.double_points { points * 2 } else { points }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Player {
    pub session_id: String,
    pub nickname: String,
    pub score: u64,
    /// Number of questions already added to `score`; makes scoring repeatable.
    pub scored_questions: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Answer {
    pub session_id: String,
    pub option: u32,
    pub answered_at: u64,
    /// When the question opened, copied so that scoring does not depend on later phases.
    pub opened_at: u64,
}

pub fn clean_nickname(raw: &str) -> Result<String, ApiError> {
    let nickname = raw.trim_matches(|character: char| character.is_whitespace() || JOINERS.contains(&character));
    let length = nickname.chars().count();
    if length == 0 || length > MAX_NICKNAME_LENGTH {
        return Err(ApiError::bad_request(format!("nickname must have 1 to {MAX_NICKNAME_LENGTH} characters")));
    }
    let shows_nothing = nickname.chars().all(|character| character.is_whitespace() || is_modifier(character));
    if shows_nothing || nickname.contains(is_invisible) {
        return Err(ApiError::bad_request("nickname must not contain invisible characters"));
    }
    let as_read: String = nickname.chars().filter(|character| !is_modifier(*character)).collect();
    if banned_words(&as_read).next().is_some() {
        return Err(ApiError::bad_request("this nickname is not allowed, choose another one"));
    }
    Ok(nickname.to_owned())
}

/// Characters that show nothing on their own but belong to emoji and to some scripts.
fn is_modifier(character: char) -> bool {
    JOINERS.contains(&character)
        || matches!(
            character,
            '\u{34F}'
                | '\u{17B4}'..='\u{17B5}'
                | '\u{180B}'..='\u{180F}'
                | '\u{FE00}'..='\u{FE0F}'
                | '\u{1D173}'..='\u{1D17A}'
                | '\u{E0000}'..='\u{E0FFF}'
        )
}

/// Characters that show nothing, or that reverse the text around them.
fn is_invisible(character: char) -> bool {
    character.is_control()
        || matches!(
            character,
            '\u{AD}'
                | '\u{61C}'
                | '\u{115F}'
                | '\u{1160}'
                | '\u{180E}'
                | '\u{200B}'
                | '\u{200E}'
                | '\u{200F}'
                | '\u{202A}'..='\u{202E}'
                | '\u{2060}'..='\u{2069}'
                | '\u{2800}'
                | '\u{3164}'
                | '\u{FEFF}'
                | '\u{FFA0}'
        )
}

#[cfg(test)]
mod tests {
    use super::*;

    const WINDOW: u64 = 10_000;
    const OPENED: u64 = 1_000_000;

    fn game(double_points: bool) -> Game {
        Game {
            id: "g".into(),
            pin: "123456".into(),
            host_id: "h".into(),
            quiz_id: "q".into(),
            source_template_id: None,
            title: "t".into(),
            max_players: 50,
            player_count: 0,
            question_count: 1,
            answer_window_ms: WINDOW,
            reveal_ms: 1,
            double_points,
            phase: Phase::Open,
            question_index: 0,
            phase_started_at: OPENED,
            phase_ends_at: OPENED + WINDOW,
            prepared: true,
            start_requested: false,
        }
    }

    fn points(option: u32, delay: u64, double_points: bool) -> u64 {
        let question =
            Question { text: "?".into(), image_key: None, options: vec!["a".into(), "b".into()], correct_option: 1 };
        let answer = Answer { session_id: "s".into(), option, answered_at: OPENED + delay, opened_at: OPENED };
        game(double_points).points(&question, &answer)
    }

    #[test]
    fn faster_correct_answers_earn_more() {
        assert_eq!(points(1, 0, false), 1000);
        assert_eq!(points(1, WINDOW / 2, false), 750);
        assert_eq!(points(1, WINDOW, false), 500);
        assert_eq!(points(1, 0, true), 2000);
    }

    #[test]
    fn wrong_and_late_answers_earn_nothing() {
        assert_eq!(points(0, 0, false), 0);
        assert_eq!(points(1, WINDOW + 1, false), 0);
    }

    #[test]
    fn answers_only_count_for_the_open_question() {
        assert!(game(false).accepts_answer(0, OPENED + WINDOW));
        assert!(!game(false).accepts_answer(1, OPENED));
        assert!(!game(false).accepts_answer(0, OPENED + WINDOW + 1));
        assert!(!Game { phase: Phase::Closed, ..game(false) }.accepts_answer(0, OPENED));
    }

    #[test]
    fn nicknames_are_trimmed_and_limited() {
        assert_eq!(clean_nickname("  Ala ").unwrap(), "Ala");
        assert!(clean_nickname("   ").is_err());
        assert!(clean_nickname(&"x".repeat(MAX_NICKNAME_LENGTH + 1)).is_err());
        assert!(clean_nickname("a\nb").is_err());
    }

    #[test]
    fn nicknames_must_be_visible_and_read_as_typed() {
        for nickname in [
            "\u{3164}",
            "\u{2800}\u{2800}",
            "\u{200B}",
            "\u{200D}",
            "\u{202E}alA",
            "A\u{2067}la",
            "\u{FE0F}",
            "\u{FE0F} \u{FE0F}",
        ] {
            assert!(clean_nickname(nickname).is_err(), "{nickname:?}");
        }
        for nickname in ["Żółć", "O'Neil-7", "👩\u{200D}💻", "❤\u{FE0F}", "李雷", "a b"] {
            assert_eq!(clean_nickname(nickname).unwrap(), nickname);
        }
    }

    #[test]
    fn rude_nicknames_are_refused_with_a_reason() {
        for nickname in ["Kurwa", "fuck_you", "SHIT123", "Kur\u{200C}wa", "Kur\u{34F}wa"] {
            let message = clean_nickname(nickname).unwrap_err().to_string();
            assert_eq!(message, "this nickname is not allowed, choose another one", "{nickname}");
        }
        assert!(clean_nickname("Scunthorpe").is_ok());
    }
}
