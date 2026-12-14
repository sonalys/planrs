pub const MAX_TITLE_CHARS: usize = 300;
pub const MAX_DESCRIPTION_CHARS: usize = 1000;
pub const MAX_SITE_CHARS: usize = 100;
pub fn clean_text(raw: &str, max_chars: usize) -> Option<String> {
    let mut cleaned = String::new();
    let mut chars = 0_usize;
    let mut pending_space = false;
    for character in raw.chars() {
        if character.is_whitespace() {
            pending_space = !cleaned.is_empty();
            continue;
        }
        if character.is_control() || is_direction_mark(character) {
            continue;
        }
        if pending_space {
            if chars + 1 >= max_chars {
                break;
            }
            cleaned.push(' ');
            chars += 1;
            pending_space = false;
        }
        if chars == max_chars {
            break;
        }
        cleaned.push(character);
        chars += 1;
    }
    (!cleaned.is_empty()).then_some(cleaned)
}
fn is_direction_mark(character: char) -> bool {
    matches!(
        character,
        '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}'
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn text_direction_marks_go() {
        assert_eq!(
            clean_text("gro.\u{202e}elpmaxe\u{202c} \u{2066}x\u{2069}\u{200f}", 300).as_deref(),
            Some("gro.elpmaxe x")
        );
    }
    #[test]
    fn whitespace_collapses_and_control_characters_go() {
        assert_eq!(
            clean_text("  Hello,\n\t  world\u{a0}!  ", 300).as_deref(),
            Some("Hello, world !")
        );
        assert_eq!(
            clean_text("bell\u{7}\u{0}ed \u{1b}[31mred\u{85}", 300).as_deref(),
            Some("belled [31mred")
        );
        assert_eq!(clean_text("a \u{0} b", 300).as_deref(), Some("a b"));
        assert_eq!(clean_text(" \n\t\u{7} ", 300), None);
        assert_eq!(clean_text("", 300), None);
    }
    #[test]
    fn texts_are_cut_on_character_boundaries() {
        let title = "é".repeat(MAX_TITLE_CHARS + 10);
        let cut = clean_text(&title, MAX_TITLE_CHARS).unwrap();
        assert_eq!(cut.chars().count(), MAX_TITLE_CHARS);
        assert_eq!(cut, "é".repeat(MAX_TITLE_CHARS));
        assert_eq!(clean_text("abc def", 4).as_deref(), Some("abc"));
        assert_eq!(clean_text("abc def", 3).as_deref(), Some("abc"));
        assert_eq!(clean_text("abc def", 5).as_deref(), Some("abc d"));
        assert_eq!(
            clean_text(&"word ".repeat(400), MAX_DESCRIPTION_CHARS)
                .unwrap()
                .chars()
                .count(),
            MAX_DESCRIPTION_CHARS - 1
        );
        assert_eq!(
            clean_text("🦀".repeat(150).as_str(), MAX_SITE_CHARS)
                .unwrap()
                .chars()
                .count(),
            MAX_SITE_CHARS
        );
    }
}
