//! What a page's `Content-Type` says (`FR-UNFURL-013`, `FR-UNFURL-020`).

/// The `type/subtype` of a `Content-Type`, trimmed, without parameters.
fn essence(content_type: &str) -> &str {
    content_type.split(';').next().unwrap_or_default().trim()
}

/// Whether a `Content-Type` names an HTML page: `text/html` or
/// `application/xhtml+xml` (`FR-UNFURL-013`).
pub fn is_html_media_type(content_type: &str) -> bool {
    let essence = essence(content_type);
    essence.eq_ignore_ascii_case("text/html")
        || essence.eq_ignore_ascii_case("application/xhtml+xml")
}

/// The `charset` parameter of a `Content-Type`, without quotes; `None` when
/// it names none (`FR-UNFURL-020`).
pub fn charset(content_type: &str) -> Option<&str> {
    content_type.split(';').skip(1).find_map(|parameter| {
        let (name, value) = parameter.split_once('=')?;
        if !name.trim().eq_ignore_ascii_case("charset") {
            return None;
        }
        let value = value.trim();
        let value = value
            .strip_prefix('"')
            .and_then(|value| value.strip_suffix('"'))
            .unwrap_or(value)
            .trim();
        (!value.is_empty()).then_some(value)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    // FR-UNFURL-013
    #[test]
    fn only_html_and_xhtml_are_pages() {
        for page in [
            "text/html",
            "Text/HTML; charset=utf-8",
            " text/html ;charset=\"windows-1252\"",
            "application/xhtml+xml",
        ] {
            assert!(is_html_media_type(page), "{page:?}");
        }
        for other in [
            "",
            "text/plain",
            "application/json",
            "image/png",
            "text/html-sandboxed",
            "application/xml",
            "text/htm",
        ] {
            assert!(!is_html_media_type(other), "{other:?}");
        }
    }

    // FR-UNFURL-020
    #[test]
    fn the_charset_parameter_is_read_without_quotes() {
        assert_eq!(charset("text/html; charset=UTF-8"), Some("UTF-8"));
        assert_eq!(
            charset("text/html;Charset=\"windows-1251\""),
            Some("windows-1251")
        );
        assert_eq!(
            charset("text/html; version=5; charset = iso-8859-1 "),
            Some("iso-8859-1")
        );
        assert_eq!(charset("text/html"), None);
        assert_eq!(charset("text/html; charset="), None);
        assert_eq!(charset("text/html; charset=\"\""), None);
    }
}
