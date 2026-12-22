//! Words that neither templates nor nicknames may contain.

/// Rejected only as whole words, because harmless words and names begin the same way: Bitche, Cuntz, shitake.
const BANNED_WORDS: [&str; 6] = ["bitch", "bitches", "cunt", "cunts", "shit", "shitty"];
/// Rejected at the beginning of a word, which also covers endings and Polish inflection.
const BANNED_STEMS: [&str; 19] = [
    "asshole",
    "bullshit",
    "chuj",
    "faggot",
    "fuck",
    "huj",
    "jebac",
    "jebać",
    "jeban",
    "kurew",
    "kurw",
    "motherfuck",
    "nigga",
    "nigger",
    "pierdol",
    "pizd",
    "skurwy",
    "spierdal",
    "wypierdal",
];

/// Banned words of a text, in lower case. Everything but letters separates words, so digits or underscores next to a
/// word do not hide it.
pub fn banned_words(text: &str) -> impl Iterator<Item = String> {
    text.split(|character: char| !character.is_alphabetic()).map(str::to_lowercase).filter(|word| is_banned(word))
}

fn is_banned(word: &str) -> bool {
    BANNED_WORDS.contains(&word) || BANNED_STEMS.iter().any(|stem| word.starts_with(stem))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn banned_words_are_found_in_any_case_and_next_to_digits_and_punctuation() {
        for text in [
            "shit",
            "What the FUCK?",
            "FuckYou",
            "xX_fucker_Xx",
            "Kurwy",
            "jebać",
            "kurwa123",
            "Skurwysyn",
            "JEBAC_was",
        ] {
            assert_eq!(banned_words(text).count(), 1, "{text}");
        }
        assert_eq!(banned_words("Shit, no shit1").collect::<Vec<_>>(), ["shit", "shit"]);
    }

    #[test]
    fn harmless_words_and_names_are_not_banned() {
        let polish = "Hubert Kurek Kurowski Pizoń Jeżewski Chudy Chu J. Chojnacki podsłuchuj kuropatwa kura";
        let english = "Scunthorpe Cuntz Bitche shitake Fuchs Nigel Nigeria Bitcoin Dick Cassandra Hughes";
        for text in [polish, english] {
            assert_eq!(banned_words(text).collect::<Vec<_>>(), [""; 0]);
        }
    }
}
