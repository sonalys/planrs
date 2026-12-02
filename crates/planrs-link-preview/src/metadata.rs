//! What a page's head says about it (`FR-UNFURL-020`–`FR-UNFURL-023`).
//!
//! The page streams through `lol_html` in the chunks it arrives in. Nothing
//! of it is kept but the few values a preview needs, and reading stops at
//! the end of the head, at the start of the body, or at the HTML limit.

use crate::{
    MAX_HTML_BYTES, PreviewableLink, media_type,
    text::{MAX_DESCRIPTION_CHARS, MAX_SITE_CHARS, MAX_TITLE_CHARS, clean_text},
};
use encoding_rs::Encoding;
use html_escape::decode_html_entities;
use lol_html::{
    AsciiCompatibleEncoding, ElementContentHandlers, HandlerResult, HtmlRewriter, MemorySettings,
    OutputSink, Selector, Settings,
    errors::SelectorError,
    html_content::{EndTag, TextChunk},
    send::{Element, SendHandlerTypes},
};
use std::{
    borrow::Cow,
    sync::{Arc, Mutex, MutexGuard, PoisonError},
};

/// What a preview shows of a page (`FR-UNFURL-021`–`FR-UNFURL-023`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PageMetadata {
    /// The first non-blank of `og:title`, `twitter:title`, and `<title>`.
    pub title: String,
    /// The first non-blank of `og:description`, `twitter:description`, and
    /// `<meta name="description">`.
    pub description: Option<String>,
    /// `og:site_name`, or the page's host without a leading `www.`.
    pub site: String,
    /// The first image link that is a previewable link once resolved
    /// against the page's URL.
    pub image: Option<PreviewableLink>,
}

/// Whether the reader wants more of the page.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ReadProgress {
    /// The head has not ended yet.
    More,
    /// The reader has read all it will: the head ended, the body began, the
    /// HTML limit was reached, or the page cannot be read further.
    Done,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Title,
    Description,
    Site,
    Image,
}

/// The `<meta>` keys a preview reads, each kind in the order it prefers
/// them (`FR-UNFURL-021`, `FR-UNFURL-023`). A key is read from `property`
/// or `name`: sites use both for Open Graph and Twitter tags.
const META_KEYS: [(&str, Kind); 11] = [
    ("og:title", Kind::Title),
    ("twitter:title", Kind::Title),
    ("og:description", Kind::Description),
    ("twitter:description", Kind::Description),
    ("description", Kind::Description),
    ("og:site_name", Kind::Site),
    ("og:image:secure_url", Kind::Image),
    ("og:image", Kind::Image),
    ("og:image:url", Kind::Image),
    ("twitter:image", Kind::Image),
    ("twitter:image:src", Kind::Image),
];
/// The `apple-touch-icon` link comes after every image key.
const TOUCH_ICON_RANK: usize = META_KEYS.len();
/// The most image links kept from one page.
const MAX_IMAGE_CANDIDATES: usize = 32;
/// The most of the `<title>` element's source that is kept: enough for
/// [`MAX_TITLE_CHARS`] characters written as entities.
const MAX_TITLE_SOURCE_BYTES: usize = 16 * 1024;

/// What the handlers found so far.
#[derive(Default)]
struct Collected {
    done: bool,
    /// The first non-blank value of each text key, cleaned; indexed like
    /// [`META_KEYS`].
    texts: [Option<String>; META_KEYS.len()],
    /// The source of the first `<title>` element.
    title: String,
    titles: usize,
    /// Image links with the rank of the key that named them.
    images: Vec<(usize, String)>,
}

impl Collected {
    fn meta(&mut self, key: &str, content: &str) {
        let Some(index) = META_KEYS
            .iter()
            .position(|(known, _)| key.eq_ignore_ascii_case(known))
        else {
            return;
        };
        let max_chars = match META_KEYS[index].1 {
            Kind::Title => MAX_TITLE_CHARS,
            Kind::Description => MAX_DESCRIPTION_CHARS,
            Kind::Site => MAX_SITE_CHARS,
            Kind::Image => {
                self.image(index, content);
                return;
            }
        };
        if self.texts[index].is_none() {
            self.texts[index] = clean_text(content, max_chars);
        }
    }

    fn image(&mut self, rank: usize, link: &str) {
        let link = link.trim();
        if !link.is_empty() && self.images.len() < MAX_IMAGE_CANDIDATES {
            self.images.push((rank, link.to_string()));
        }
    }

    fn text(&mut self, key: &str) -> Option<String> {
        let index = META_KEYS.iter().position(|(known, _)| *known == key)?;
        self.texts[index].take()
    }
}

fn lock(collected: &Mutex<Collected>) -> MutexGuard<'_, Collected> {
    // A handler that panicked left nothing half-written worth refusing.
    collected.lock().unwrap_or_else(PoisonError::into_inner)
}

/// The rewriter's copy of the page is not needed.
struct Discard;

impl OutputSink for Discard {
    fn handle_chunk(&mut self, _chunk: &[u8]) {}
}

type Handlers = (
    Cow<'static, Selector>,
    ElementContentHandlers<'static, SendHandlerTypes>,
);

fn handlers(selector: &str) -> Result<Handlers, SelectorError> {
    Ok((
        Cow::Owned(selector.parse::<Selector>()?),
        ElementContentHandlers::default(),
    ))
}

fn element_handlers(
    selector: &str,
    handler: impl FnMut(&mut Element<'_, '_>) -> HandlerResult + Send + 'static,
) -> Result<Handlers, SelectorError> {
    let (selector, handlers) = handlers(selector)?;
    Ok((selector, handlers.element(handler)))
}

fn settings(
    collected: &Arc<Mutex<Collected>>,
    declared: Option<AsciiCompatibleEncoding>,
) -> Result<Settings<'static, 'static, SendHandlerTypes>, SelectorError> {
    let meta = {
        let collected = collected.clone();
        element_handlers("meta", move |element| {
            let mut collected = lock(&collected);
            if collected.done {
                return Ok(());
            }
            let Some(content) = element.get_attribute("content") else {
                return Ok(());
            };
            let content = decode_html_entities(&content);
            for attribute in ["property", "name"] {
                if let Some(key) = element.get_attribute(attribute) {
                    collected.meta(key.trim(), &content);
                }
            }
            Ok(())
        })?
    };
    let link = {
        let collected = collected.clone();
        element_handlers("link", move |element| {
            let mut collected = lock(&collected);
            if collected.done {
                return Ok(());
            }
            let touch_icon = element.get_attribute("rel").is_some_and(|rel| {
                rel.split_ascii_whitespace()
                    .any(|token| token.eq_ignore_ascii_case("apple-touch-icon"))
            });
            if let Some(href) = element.get_attribute("href").filter(|_| touch_icon) {
                collected.image(TOUCH_ICON_RANK, &decode_html_entities(&href));
            }
            Ok(())
        })?
    };
    let title = {
        let element_state = collected.clone();
        let text_state = collected.clone();
        let (selector, handlers) = handlers("title")?;
        (
            selector,
            handlers
                .element(move |_: &mut Element<'_, '_>| -> HandlerResult {
                    let mut collected = lock(&element_state);
                    if !collected.done {
                        collected.titles += 1;
                    }
                    Ok(())
                })
                .text(move |chunk: &mut TextChunk<'_>| -> HandlerResult {
                    let mut collected = lock(&text_state);
                    if !collected.done
                        && collected.titles == 1
                        && collected.title.len() < MAX_TITLE_SOURCE_BYTES
                    {
                        collected.title.push_str(chunk.as_str());
                    }
                    Ok(())
                }),
        )
    };
    // The head is all a preview needs: reading stops where it ends.
    let head = {
        let collected = collected.clone();
        element_handlers("head", move |element| {
            let collected = collected.clone();
            element.on_end_tag(Box::new(move |_: &mut EndTag<'_>| -> HandlerResult {
                lock(&collected).done = true;
                Ok(())
            }))
        })?
    };
    let body = {
        let collected = collected.clone();
        element_handlers("body", move |_| {
            lock(&collected).done = true;
            Ok(())
        })?
    };

    Ok(Settings::new_send()
        .append_element_content_handler(meta)
        .append_element_content_handler(link)
        .append_element_content_handler(title)
        .append_element_content_handler(head)
        .append_element_content_handler(body)
        // The page's own charset is honoured only when the header names
        // none (`FR-UNFURL-020`).
        .with_encoding(declared.unwrap_or_else(AsciiCompatibleEncoding::utf_8))
        .with_adjust_charset_on_meta_tag(declared.is_none())
        // Markup a browser would read either way still has a head to read.
        .with_strict(false)
        .with_memory_settings(MemorySettings::new().with_max_allowed_memory_usage(MAX_HTML_BYTES)))
}

/// Reads a page's head as it arrives (`FR-UNFURL-020`).
pub struct MetadataReader {
    /// `None` once the page cannot be read further.
    rewriter: Option<HtmlRewriter<'static, Discard, SendHandlerTypes>>,
    collected: Arc<Mutex<Collected>>,
    read: usize,
}

impl MetadataReader {
    /// A reader for a page whose `Content-Type` is `content_type`. The page
    /// is decoded with the header's charset, or with its `<meta charset>`
    /// when the header names none, and as UTF-8 otherwise.
    pub fn new(content_type: Option<&str>) -> Self {
        let declared = content_type
            .and_then(media_type::charset)
            .and_then(|label| Encoding::for_label_no_replacement(label.as_bytes()))
            .and_then(AsciiCompatibleEncoding::new);
        let collected = Arc::new(Mutex::new(Collected::default()));
        // The selectors are constants; one that did not parse leaves a
        // reader that finds nothing, never a panic.
        let rewriter = settings(&collected, declared)
            .ok()
            .map(|settings| HtmlRewriter::new(settings, Discard));
        Self {
            rewriter,
            collected,
            read: 0,
        }
    }

    /// Reads the next `chunk` of the page. Bytes past the HTML limit are not
    /// read.
    pub fn write(&mut self, chunk: &[u8]) -> ReadProgress {
        let Some(rewriter) = self.rewriter.as_mut() else {
            return ReadProgress::Done;
        };
        let room = MAX_HTML_BYTES.saturating_sub(self.read);
        let chunk = &chunk[..chunk.len().min(room)];
        self.read += chunk.len();
        if rewriter.write(chunk).is_err() {
            // A failed rewriter cannot be used again; what it found stays.
            self.rewriter = None;
            return ReadProgress::Done;
        }
        if lock(&self.collected).done || self.read >= MAX_HTML_BYTES {
            ReadProgress::Done
        } else {
            ReadProgress::More
        }
    }

    /// What the page says, read from `page`, its final URL; `None` when it
    /// has no title (`FR-UNFURL-013`, `FR-UNFURL-021`–`FR-UNFURL-023`).
    pub fn finish(mut self, page: &PreviewableLink) -> Option<PageMetadata> {
        if let Some(rewriter) = self.rewriter.take() {
            // Flushes text the parser still holds, as at the end of a page.
            let _ = rewriter.end();
        }
        let mut collected = std::mem::take(&mut *lock(&self.collected));

        let title = collected
            .text("og:title")
            .or_else(|| collected.text("twitter:title"))
            .or_else(|| clean_text(&decode_html_entities(&collected.title), MAX_TITLE_CHARS))?;
        let description = collected
            .text("og:description")
            .or_else(|| collected.text("twitter:description"))
            .or_else(|| collected.text("description"));
        let host = page.host();
        let site = collected
            .text("og:site_name")
            .or_else(|| clean_text(host.strip_prefix("www.").unwrap_or(host), MAX_SITE_CHARS))
            .unwrap_or_else(|| host.to_string());
        // Stable: links of one rank stay in page order.
        collected.images.sort_by_key(|(rank, _)| *rank);
        let image = collected
            .images
            .iter()
            .find_map(|(_, link)| page.join(link).ok());
        Some(PageMetadata {
            title,
            description,
            site,
            image,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn page(link: &str) -> PreviewableLink {
        PreviewableLink::parse(link).unwrap()
    }

    /// Reads `html` whole, as one chunk.
    fn read(content_type: Option<&str>, html: &[u8], link: &str) -> Option<PageMetadata> {
        let mut reader = MetadataReader::new(content_type);
        reader.write(html);
        reader.finish(&page(link))
    }

    fn read_html(html: &str) -> Option<PageMetadata> {
        read(
            Some("text/html"),
            html.as_bytes(),
            "https://www.example.com/a/b",
        )
    }

    // FR-UNFURL-021
    #[test]
    fn open_graph_comes_before_twitter_before_the_document() {
        let metadata = read_html(
            r#"<!doctype html><html><head>
            <title>Document title</title>
            <meta name="description" content="Plain description">
            <meta name="twitter:title" content="Twitter title">
            <meta property="og:title" content="Open Graph title">
            <meta name="twitter:description" content="Twitter description">
            <meta property="og:description" content="Open Graph description">
            <meta property="og:site_name" content="Example Site">
            </head><body></body></html>"#,
        )
        .unwrap();
        assert_eq!(metadata.title, "Open Graph title");
        assert_eq!(
            metadata.description.as_deref(),
            Some("Open Graph description")
        );
        assert_eq!(metadata.site, "Example Site");

        let metadata = read_html(
            r#"<head><title>Document title</title>
            <meta name="description" content="Plain description">
            <meta name="twitter:title" content="Twitter title">
            <meta name="twitter:description" content="Twitter description">"#,
        )
        .unwrap();
        assert_eq!(metadata.title, "Twitter title");
        assert_eq!(metadata.description.as_deref(), Some("Twitter description"));
        // Without `og:site_name`, the host without `www.`.
        assert_eq!(metadata.site, "example.com");

        let metadata =
            read_html(r#"<title>Document title</title><meta name="description" content="Plain">"#)
                .unwrap();
        assert_eq!(metadata.title, "Document title");
        assert_eq!(metadata.description.as_deref(), Some("Plain"));

        let metadata = read_html("<title>Only a title</title>").unwrap();
        assert_eq!(metadata.description, None);
        assert_eq!(metadata.image, None);
        let metadata = read(
            Some("text/html"),
            b"<title>t</title>",
            "https://docs.example.org/",
        )
        .unwrap();
        assert_eq!(metadata.site, "docs.example.org");
    }

    // FR-UNFURL-021
    #[test]
    fn keys_are_read_from_property_or_name_and_blank_values_are_skipped() {
        let metadata = read_html(
            r#"<head>
            <meta name="og:title" content="   ">
            <meta property="twitter:title" content="From property">
            <meta property="og:description" content="">
            <meta name="OG:Description" content=" Upper-case key ">
            <meta property="og:site_name">
            <title>Fallback</title></head>"#,
        )
        .unwrap();
        assert_eq!(metadata.title, "From property");
        assert_eq!(metadata.description.as_deref(), Some("Upper-case key"));
        assert_eq!(metadata.site, "example.com");
    }

    // FR-UNFURL-013, FR-UNFURL-021
    #[test]
    fn a_page_without_a_title_has_no_preview() {
        assert_eq!(read_html(""), None);
        assert_eq!(
            read_html(r#"<head><meta property="og:description" content="d"><title> </title>"#),
            None
        );
        assert_eq!(read_html("<p>Just text</p>"), None);
        assert_eq!(
            read(Some("text/html"), b"\x00\xff\xfe", "https://example.com/"),
            None
        );
    }

    // FR-UNFURL-021, FR-UNFURL-022
    #[test]
    fn entities_are_decoded_and_texts_cleaned() {
        let metadata = read_html(
            "<title>\n  Tom &amp; Jerry&#39;s\t&eacute;t&eacute; &lt;3 &#x1F980;\u{7}  </title>\
             <meta name=description content=\"a&nbsp;&nbsp;b &quot;c&quot;\">",
        )
        .unwrap();
        assert_eq!(metadata.title, "Tom & Jerry's été <3 🦀");
        assert_eq!(metadata.description.as_deref(), Some("a b \"c\""));

        let long = format!(
            "<meta property=\"og:title\" content=\"{}\">\
             <meta property=\"og:description\" content=\"{}\">\
             <meta property=\"og:site_name\" content=\"{}\">",
            "t".repeat(400),
            "d".repeat(1200),
            "s".repeat(150)
        );
        let metadata = read_html(&long).unwrap();
        assert_eq!(metadata.title.chars().count(), MAX_TITLE_CHARS);
        assert_eq!(
            metadata.description.unwrap().chars().count(),
            MAX_DESCRIPTION_CHARS
        );
        assert_eq!(metadata.site.chars().count(), MAX_SITE_CHARS);
    }

    // FR-UNFURL-021
    #[test]
    fn only_the_first_title_element_counts() {
        let metadata = read_html("<title>First</title><title>Second</title>").unwrap();
        assert_eq!(metadata.title, "First");
    }

    // FR-UNFURL-020
    #[test]
    fn reading_stops_at_the_end_of_the_head() {
        let mut reader = MetadataReader::new(Some("text/html"));
        assert_eq!(
            reader.write(b"<html><head><title>Head</title>"),
            ReadProgress::More
        );
        assert_eq!(
            reader.write(
                b"</head><body><meta property=\"og:title\" content=\"Body\">\
                  <svg><title>Icon</title></svg>"
            ),
            ReadProgress::Done
        );
        let metadata = reader.finish(&page("https://example.com/")).unwrap();
        assert_eq!(metadata.title, "Head");

        // A page without `</head>` stops where its body begins.
        let mut reader = MetadataReader::new(None);
        assert_eq!(
            reader.write(b"<title>Page</title><body><meta property=\"og:title\" content=\"x\">"),
            ReadProgress::Done
        );
        assert_eq!(
            reader.finish(&page("https://example.com/")).unwrap().title,
            "Page"
        );
    }

    // FR-UNFURL-020, NFR-UNFURL-004
    #[test]
    fn at_most_the_html_limit_is_read() {
        let padding = format!("<head><!--{}-->", "x".repeat(MAX_HTML_BYTES));
        let mut reader = MetadataReader::new(Some("text/html"));
        assert_eq!(reader.write(padding.as_bytes()), ReadProgress::Done);
        // The title past the limit is never read.
        assert_eq!(reader.write(b"<title>Too late</title>"), ReadProgress::Done);
        assert_eq!(reader.finish(&page("https://example.com/")), None);

        // In chunks, up to the limit and not a byte more.
        let mut reader = MetadataReader::new(Some("text/html"));
        let head = b"<head><title>In time</title>";
        assert_eq!(reader.write(head), ReadProgress::More);
        let filler = vec![b' '; 64 * 1024];
        let mut progress = ReadProgress::More;
        let mut written = head.len();
        while progress == ReadProgress::More {
            progress = reader.write(&filler);
            written += filler.len();
        }
        assert!(written >= MAX_HTML_BYTES);
        assert!(written < MAX_HTML_BYTES + filler.len());
        assert_eq!(
            reader.finish(&page("https://example.com/")).unwrap().title,
            "In time"
        );
    }

    // FR-UNFURL-020
    #[test]
    fn pages_are_read_in_any_chunks() {
        let html = "<html><head><meta charset=utf-8><title>Caf\u{e9} &amp; cr\u{e8}me</title>\
                    <meta property=\"og:image\" content=\"/i.png\"></head>";
        let mut reader = MetadataReader::new(Some("text/html"));
        for byte in html.as_bytes() {
            reader.write(std::slice::from_ref(byte));
        }
        let metadata = reader.finish(&page("https://example.com/x")).unwrap();
        assert_eq!(metadata.title, "Café & crème");
        assert_eq!(
            metadata.image.unwrap().as_str(),
            "https://example.com/i.png"
        );
    }

    // FR-UNFURL-020
    #[test]
    fn the_header_charset_comes_before_the_page_charset_before_utf_8() {
        let (cyrillic, _, _) = encoding_rs::WINDOWS_1251.encode("Привет");
        let (latin, _, _) = encoding_rs::WINDOWS_1252.encode("Café");
        let mut html = b"<head><title>".to_vec();
        html.extend_from_slice(&cyrillic);
        html.extend_from_slice(b"</title></head>");

        let link = "https://example.com/";
        let title = |content_type: &str, html: &[u8]| {
            read(Some(content_type), html, link).map(|metadata| metadata.title)
        };
        assert_eq!(
            title("text/html; charset=windows-1251", &html).as_deref(),
            Some("Привет")
        );
        // A `<meta charset>` applies when the header names none.
        let mut declared = b"<meta charset=\"windows-1251\">".to_vec();
        declared.extend_from_slice(&html);
        assert_eq!(title("text/html", &declared).as_deref(), Some("Привет"));
        let mut equiv =
            b"<meta http-equiv=\"Content-Type\" content=\"text/html; charset=windows-1251\">"
                .to_vec();
        equiv.extend_from_slice(&html);
        assert_eq!(title("text/html", &equiv).as_deref(), Some("Привет"));
        // The header wins over the page.
        let mut latin_page = b"<meta charset=\"windows-1251\"><title>".to_vec();
        latin_page.extend_from_slice(&latin);
        latin_page.extend_from_slice(b"</title>");
        assert_eq!(
            title("text/html; charset=windows-1252", &latin_page).as_deref(),
            Some("Café")
        );
        // Without either, UTF-8.
        assert_eq!(
            title("text/html", "<title>Привет</title>".as_bytes()).as_deref(),
            Some("Привет")
        );
        // A charset that cannot be read as ASCII falls back like none.
        assert_eq!(
            title(
                "text/html; charset=utf-16",
                "<title>Plain</title>".as_bytes()
            )
            .as_deref(),
            Some("Plain")
        );
    }

    // FR-UNFURL-023
    #[test]
    fn the_image_is_the_first_previewable_link_in_key_order() {
        let metadata = read_html(
            r#"<head><title>t</title>
            <link rel="icon apple-touch-icon" href="/touch.png">
            <meta name="twitter:image:src" content="https://img.example.net/src.png">
            <meta name="twitter:image" content="https://img.example.net/twitter.png">
            <meta property="og:image:url" content="https://img.example.net/url.png">
            <meta property="og:image" content="../og.png?a=1&amp;b=2">
            <meta property="og:image:secure_url" content="https://img.example.net/secure.png">
            </head>"#,
        )
        .unwrap();
        assert_eq!(
            metadata.image.unwrap().as_str(),
            "https://img.example.net/secure.png"
        );

        // Resolved against the page's final URL.
        let metadata = read_html(
            r#"<head><title>t</title><meta property="og:image" content="../og.png?a=1&amp;b=2">"#,
        )
        .unwrap();
        assert_eq!(
            metadata.image.unwrap().as_str(),
            "https://www.example.com/og.png?a=1&b=2"
        );

        // Links that are not previewable are passed over.
        let metadata = read_html(
            r#"<head><title>t</title>
            <meta property="og:image" content="http://img.example.net/plain.png">
            <meta property="og:image" content="https://10.0.0.1/private.png">
            <meta property="og:image" content="data:image/png;base64,AAAA">
            <meta name="twitter:image" content="  ">
            <link rel="Apple-Touch-Icon" href="//cdn.example.org/touch.png">
            </head>"#,
        )
        .unwrap();
        assert_eq!(
            metadata.image.unwrap().as_str(),
            "https://cdn.example.org/touch.png"
        );

        let metadata = read_html(
            r#"<head><title>t</title><link rel="icon" href="/favicon.png">
            <link rel="apple-touch-icon-precomposed" href="/old.png">"#,
        )
        .unwrap();
        assert_eq!(metadata.image, None);
    }
}
