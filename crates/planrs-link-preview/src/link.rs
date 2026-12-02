//! Which links may be fetched (`FR-UNFURL-005`, `FR-UNFURL-012`,
//! `FR-UNFURL-023`).

use std::fmt;
use url::{Host, Url};

/// The longest previewable link, in characters (`FR-UNFURL-005`).
pub const MAX_LINK_CHARS: usize = 4096;

/// Why a link may not be fetched. The messages never repeat the link
/// (`NFR-UNFURL-003`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LinkError {
    /// Longer than [`MAX_LINK_CHARS`].
    TooLong,
    /// Not an absolute URL.
    Malformed,
    /// Not `https`.
    NotHttps,
    /// Carries a user name or a password.
    Credentials,
    /// Its host is an IP address, or a name of fewer than two labels or with
    /// an empty one.
    NotADomainName,
    /// Names a port other than 443.
    Port,
}

impl fmt::Display for LinkError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(match self {
            Self::TooLong => "A link can be at most 4096 characters long",
            Self::Malformed => "Not a link",
            Self::NotHttps => "Only https links can be previewed",
            Self::Credentials => "A link with a user name or password cannot be previewed",
            Self::NotADomainName => "Only links to a domain name can be previewed",
            Self::Port => "Only links to the standard https port can be previewed",
        })
    }
}

impl std::error::Error for LinkError {}

/// An absolute `https` URL without a user name or password, at most 4096
/// characters, whose host is a domain name of at least two non-empty labels,
/// whose port is absent or 443, and without a fragment (`FR-UNFURL-005`).
///
/// `Debug` does not show the link, so it cannot reach a log by accident
/// (`NFR-UNFURL-003`).
#[derive(Clone, PartialEq, Eq)]
pub struct PreviewableLink(Url);

impl fmt::Debug for PreviewableLink {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("PreviewableLink(..)")
    }
}

impl PreviewableLink {
    /// Parses `input` as a previewable link and drops its fragment.
    pub fn parse(input: &str) -> Result<Self, LinkError> {
        // Counted before parsing, so a huge input costs nothing more.
        if input.len() > MAX_LINK_CHARS && input.chars().count() > MAX_LINK_CHARS {
            return Err(LinkError::TooLong);
        }
        let url = Url::parse(input).map_err(|_| LinkError::Malformed)?;
        Self::from_url(url)
    }

    /// `url` as a previewable link, without its fragment.
    pub fn from_url(mut url: Url) -> Result<Self, LinkError> {
        url.set_fragment(None);
        if url.scheme() != "https" {
            return Err(LinkError::NotHttps);
        }
        if !url.username().is_empty() || url.password().is_some() {
            return Err(LinkError::Credentials);
        }
        // The URL parser reads every numeric host form (`0x7f.1`,
        // `2130706433`) as an IP address, so a domain is never one.
        match url.host() {
            Some(Host::Domain(domain)) if is_domain_name(domain) => {}
            _ => return Err(LinkError::NotADomainName),
        }
        // A URL names no port when it names the scheme's default, 443.
        if url.port().is_some() {
            return Err(LinkError::Port);
        }
        // A serialized URL is ASCII, so its length is its character count.
        if url.as_str().len() > MAX_LINK_CHARS {
            return Err(LinkError::TooLong);
        }
        Ok(Self(url))
    }

    /// `reference` resolved against this link, as a previewable link: a
    /// redirect's `Location` or a page's image link (`FR-UNFURL-012`,
    /// `FR-UNFURL-023`).
    pub fn join(&self, reference: &str) -> Result<Self, LinkError> {
        if reference.len() > MAX_LINK_CHARS && reference.chars().count() > MAX_LINK_CHARS {
            return Err(LinkError::TooLong);
        }
        let url = self.0.join(reference).map_err(|_| LinkError::Malformed)?;
        Self::from_url(url)
    }

    pub fn as_url(&self) -> &Url {
        &self.0
    }

    pub fn as_str(&self) -> &str {
        self.0.as_str()
    }

    /// The link's host name, lowercase and in its ASCII form.
    pub fn host(&self) -> &str {
        self.0.host_str().unwrap_or_default()
    }

    pub fn into_url(self) -> Url {
        self.0
    }
}

impl fmt::Display for PreviewableLink {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(self.as_str())
    }
}

/// At least two labels, none of them empty.
fn is_domain_name(domain: &str) -> bool {
    let mut labels = 0_usize;
    for label in domain.split('.') {
        if label.is_empty() {
            return false;
        }
        labels += 1;
    }
    labels >= 2
}

#[cfg(test)]
mod tests {
    use super::*;

    // FR-UNFURL-005
    #[test]
    fn https_links_to_domain_names_are_previewable_without_their_fragment() {
        let link = PreviewableLink::parse("https://Example.COM/path?q=1#section").unwrap();
        assert_eq!(link.as_str(), "https://example.com/path?q=1");
        assert_eq!(link.host(), "example.com");
        assert_eq!(
            PreviewableLink::parse("https://www.example.co.uk:443/")
                .unwrap()
                .as_str(),
            "https://www.example.co.uk/"
        );
        // International names are kept in their ASCII form.
        assert_eq!(
            PreviewableLink::parse("https://bücher.example/")
                .unwrap()
                .host(),
            "xn--bcher-kva.example"
        );
        assert_eq!(
            format!(
                "{:?}",
                PreviewableLink::parse("https://example.com/secret").unwrap()
            ),
            "PreviewableLink(..)"
        );
    }

    // FR-UNFURL-005
    #[test]
    fn other_links_are_not_previewable() {
        for (input, error) in [
            ("", LinkError::Malformed),
            ("example.com", LinkError::Malformed),
            ("/relative/path", LinkError::Malformed),
            ("http://example.com/", LinkError::NotHttps),
            ("ftp://example.com/", LinkError::NotHttps),
            ("javascript:alert(1)", LinkError::NotHttps),
            ("data:text/html,hi", LinkError::NotHttps),
            ("https://user@example.com/", LinkError::Credentials),
            ("https://user:secret@example.com/", LinkError::Credentials),
            ("https://:secret@example.com/", LinkError::Credentials),
            ("https://localhost/", LinkError::NotADomainName),
            ("https://intranet/", LinkError::NotADomainName),
            ("https://example.com./", LinkError::NotADomainName),
            ("https://a..example/", LinkError::NotADomainName),
            ("https://127.0.0.1/", LinkError::NotADomainName),
            ("https://10.1.2.3/", LinkError::NotADomainName),
            ("https://0x7f.1/", LinkError::NotADomainName),
            ("https://2130706433/", LinkError::NotADomainName),
            ("https://[::1]/", LinkError::NotADomainName),
            ("https://[::ffff:127.0.0.1]/", LinkError::NotADomainName),
            ("https://example.com:8443/", LinkError::Port),
            ("https://example.com:80/", LinkError::Port),
        ] {
            assert_eq!(PreviewableLink::parse(input), Err(error), "{input:?}");
        }
    }

    // FR-UNFURL-005
    #[test]
    fn links_are_at_most_4096_characters() {
        let prefix = "https://example.com/";
        let longest = format!("{prefix}{}", "a".repeat(MAX_LINK_CHARS - prefix.len()));
        assert!(PreviewableLink::parse(&longest).is_ok());
        let longer = format!("{longest}a");
        assert_eq!(PreviewableLink::parse(&longer), Err(LinkError::TooLong));
        // Counted as the link is fetched, after escaping.
        let escaped = format!("{prefix}{}", "é".repeat(2000));
        assert_eq!(PreviewableLink::parse(&escaped), Err(LinkError::TooLong));
    }

    // FR-UNFURL-012, FR-UNFURL-023
    #[test]
    fn references_resolve_against_the_link_and_follow_the_same_rules() {
        let page = PreviewableLink::parse("https://example.com/a/b").unwrap();
        assert_eq!(
            page.join("c.png").unwrap().as_str(),
            "https://example.com/a/c.png"
        );
        assert_eq!(
            page.join("/top#x").unwrap().as_str(),
            "https://example.com/top"
        );
        assert_eq!(
            page.join("//cdn.example.net/i.png").unwrap().as_str(),
            "https://cdn.example.net/i.png"
        );
        assert_eq!(
            page.join("https://other.example/").unwrap().as_str(),
            "https://other.example/"
        );
        assert_eq!(page.join("http://example.com/"), Err(LinkError::NotHttps));
        assert_eq!(
            page.join("https://169.254.169.254/latest/meta-data"),
            Err(LinkError::NotADomainName)
        );
        assert_eq!(
            page.join("https://localhost/"),
            Err(LinkError::NotADomainName)
        );
        assert_eq!(page.join("https://example.com:22/"), Err(LinkError::Port));
    }
}
