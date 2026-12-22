//! The seeded templates follow the rules for templates of hosts, which the job itself does not check.

use std::collections::HashSet;

use common::moderation::banned_words;
use common::quiz::{Question, has_length, validate};
use serde::Deserialize;
use uuid::Uuid;

const MAX_TITLE_LENGTH: usize = 100;
const MAX_DESCRIPTION_LENGTH: usize = 500;

#[derive(Deserialize)]
struct Template {
    id: Uuid,
    title: String,
    description: String,
    questions: Vec<Question>,
}

#[test]
fn seeded_templates_are_valid() {
    let json = include_str!("../seed/templates.json");
    let templates: Vec<Template> = serde_json::from_str(json).unwrap();
    assert_eq!(templates.iter().map(|template| template.id).collect::<HashSet<_>>().len(), templates.len());
    assert_eq!(banned_words(json).next(), None);
    for Template { title, description, questions, .. } in &templates {
        assert!(has_length(title, MAX_TITLE_LENGTH) && has_length(description, MAX_DESCRIPTION_LENGTH), "{title}");
        validate(questions).unwrap_or_else(|error| panic!("{title}: {error}"));
        for Question { text, options, .. } in questions {
            assert_eq!(options.iter().collect::<HashSet<_>>().len(), options.len(), "{title}: {text}");
        }
    }
}
