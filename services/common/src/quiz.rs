//! Quiz questions, as exchanged between services.

use serde::{Deserialize, Serialize};

use crate::error::ApiError;

pub const MAX_QUESTIONS: usize = 50;
const OPTION_COUNT: std::ops::RangeInclusive<usize> = 2..=4;
const MAX_TEXT_LENGTH: usize = 300;
const MAX_OPTION_LENGTH: usize = 120;
pub const IMAGE_KEY_PREFIX: &str = "resized/";
const MAX_IMAGE_KEY_LENGTH: usize = 200;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Question {
    pub text: String,
    #[serde(default)]
    pub image_key: Option<String>,
    pub options: Vec<String>,
    pub correct_option: u32,
}

impl Question {
    fn is_valid(&self) -> bool {
        has_length(&self.text, MAX_TEXT_LENGTH)
            && OPTION_COUNT.contains(&self.options.len())
            && self.options.iter().all(|option| has_length(option, MAX_OPTION_LENGTH))
            && (self.correct_option as usize) < self.options.len()
            && self.image_key.as_deref().is_none_or(is_image_key)
    }
}

/// Questions may only show images that the resizing step has produced.
pub fn is_image_key(key: &str) -> bool {
    let allowed = |byte: u8| byte.is_ascii_alphanumeric() || b"-_./".contains(&byte);
    key.starts_with(IMAGE_KEY_PREFIX)
        && key.len() <= MAX_IMAGE_KEY_LENGTH
        && key.bytes().all(allowed)
        && !key.contains("..")
}

/// Checks a quiz before it is stored. Drafts may be empty.
pub fn validate(questions: &[Question]) -> Result<(), ApiError> {
    if questions.len() > MAX_QUESTIONS {
        return Err(ApiError::bad_request(format!("a quiz has at most {MAX_QUESTIONS} questions")));
    }
    match questions.iter().position(|question| !question.is_valid()) {
        Some(index) => Err(ApiError::bad_request(format!("question {} is not valid", index + 1))),
        None => Ok(()),
    }
}

/// Control characters, which PostgreSQL partly rejects; tabs and line breaks come with pasted text and are fine.
fn is_forbidden(character: char) -> bool {
    character.is_control() && !matches!(character, '\t' | '\r' | '\n')
}

/// True for non-blank, printable text of at most `max` characters.
pub fn has_length(text: &str, max: usize) -> bool {
    !text.trim().is_empty() && text.chars().count() <= max && !text.contains(is_forbidden)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn question(options: usize, correct_option: u32) -> Question {
        Question { text: "?".into(), image_key: None, options: vec!["a".into(); options], correct_option }
    }

    #[test]
    fn text_must_be_printable() {
        for pasted in ["two\nlines", "two\r\nlines", "Paris\t"] {
            assert!(has_length(pasted, 10), "{pasted:?}");
        }
        assert!(!has_length("nul\0", 10));
        assert!(!has_length("  ", 10));
    }

    #[test]
    fn images_come_from_the_resized_prefix() {
        let with_image = |key: &str| Question { image_key: Some(key.into()), ..question(2, 0) };
        assert!(validate(&[with_image("resized/a-1.webp")]).is_ok());
        for key in ["uploads/a.png", "resized/../uploads/a.png", "resized/a b", &format!("resized/{}", "x".repeat(300))]
        {
            assert!(validate(&[with_image(key)]).is_err(), "{key}");
        }
    }

    #[test]
    fn questions_need_two_to_four_options_and_a_correct_one() {
        assert!(validate(&[]).is_ok());
        assert!(validate(&[question(2, 1), question(4, 3)]).is_ok());
        assert!(validate(&[question(1, 0)]).is_err());
        assert!(validate(&[question(5, 0)]).is_err());
        assert!(validate(&[question(2, 2)]).is_err());
        assert!(validate(&vec![question(2, 0); MAX_QUESTIONS + 1]).is_err());
    }
}
