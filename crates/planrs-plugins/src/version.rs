//! Semantic version parsing and comparison for plugin update checks
//! (DR-0084, `FR-PLUGIN-082`, `FR-PLUGIN-083`).

use std::cmp::Ordering;

/// A parsed `MAJOR.MINOR.PATCH[-prerelease][+build]` version.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SemVer {
    pub major: u64,
    pub minor: u64,
    pub patch: u64,
    pub pre: Vec<PreIdent>,
}

/// One dot-separated pre-release identifier (`SemVer` 2.0.0 §11).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PreIdent {
    Numeric(u64),
    Alpha(String),
}

impl Ord for PreIdent {
    fn cmp(&self, other: &Self) -> Ordering {
        match (self, other) {
            (Self::Numeric(a), Self::Numeric(b)) => a.cmp(b),
            // SemVer 2.0.0 §11.4.3: numeric identifiers always have lower precedence.
            (Self::Numeric(_), Self::Alpha(_)) => Ordering::Less,
            (Self::Alpha(_), Self::Numeric(_)) => Ordering::Greater,
            (Self::Alpha(a), Self::Alpha(b)) => a.cmp(b),
        }
    }
}

impl PartialOrd for PreIdent {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for SemVer {
    fn cmp(&self, other: &Self) -> Ordering {
        self.major
            .cmp(&other.major)
            .then_with(|| self.minor.cmp(&other.minor))
            .then_with(|| self.patch.cmp(&other.patch))
            .then_with(|| match (self.pre.is_empty(), other.pre.is_empty()) {
                (true, true) => Ordering::Equal,
                // A normal version has higher precedence than a pre-release version.
                (true, false) => Ordering::Greater,
                (false, true) => Ordering::Less,
                (false, false) => self.pre.cmp(&other.pre),
            })
    }
}

impl PartialOrd for SemVer {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl SemVer {
    /// Parses a `SemVer` string (tolerating an optional leading `v`).
    pub fn parse(text: &str) -> Option<Self> {
        let trimmed = text.trim();
        let without_v = trimmed.strip_prefix('v').unwrap_or(trimmed);
        // Build metadata does not affect precedence.
        let without_build = without_v.split('+').next()?;
        let (core, pre_str) = match without_build.split_once('-') {
            Some((core, pre)) if !pre.is_empty() => (core, Some(pre)),
            Some(_) => return None,
            None => (without_build, None),
        };
        let mut parts = core.split('.');
        let major = parts.next()?.parse::<u64>().ok()?;
        let minor = parts.next()?.parse::<u64>().ok()?;
        let patch = parts.next()?.parse::<u64>().ok()?;
        if parts.next().is_some() {
            return None;
        }
        let pre = match pre_str {
            None => Vec::new(),
            Some(pre) => pre
                .split('.')
                .map(|ident| {
                    if ident.is_empty() {
                        return None;
                    }
                    if ident.chars().all(|c| c.is_ascii_digit()) {
                        ident.parse::<u64>().ok().map(PreIdent::Numeric)
                    } else {
                        Some(PreIdent::Alpha(ident.to_owned()))
                    }
                })
                .collect::<Option<Vec<_>>>()?,
        };
        Some(Self {
            major,
            minor,
            patch,
            pre,
        })
    }
}

/// Compares two plugin version strings by `SemVer` 2.0.0 when both parse,
/// falling back to lexicographical order otherwise.
#[must_use]
pub fn compare_versions(left: &str, right: &str) -> Ordering {
    match (SemVer::parse(left), SemVer::parse(right)) {
        (Some(a), Some(b)) => a.cmp(&b),
        _ => left.cmp(right),
    }
}

/// Whether `candidate` is strictly newer than `current` (`FR-PLUGIN-082`).
#[must_use]
pub fn is_newer_version(current: &str, candidate: &str) -> bool {
    if current == candidate {
        return false;
    }
    match (SemVer::parse(current), SemVer::parse(candidate)) {
        (Some(cur), Some(cand)) => cand > cur,
        _ => false,
    }
}

/// Whether `candidate` is a `SemVer` major version increase over `current`
/// (e.g. `1.x` -> `2.0.0`, or `0.x` -> `1.0.0` when moving to 1.0+).
#[must_use]
pub fn is_major_bump(current: &str, candidate: &str) -> bool {
    match (SemVer::parse(current), SemVer::parse(candidate)) {
        (Some(cur), Some(cand)) => cand.major > cur.major,
        _ => false,
    }
}

/// Whether `candidate` is a `0.x -> 0.y` minor increase in pre-1.0 `SemVer`.
#[must_use]
pub fn is_pre_one_minor_bump(current: &str, candidate: &str) -> bool {
    match (SemVer::parse(current), SemVer::parse(candidate)) {
        (Some(cur), Some(cand)) => cur.major == 0 && cand.major == 0 && cand.minor > cur.minor,
        _ => false,
    }
}

/// Whether `candidate` is older than `current`.
#[must_use]
pub fn is_downgrade(current: &str, candidate: &str) -> bool {
    match (SemVer::parse(current), SemVer::parse(candidate)) {
        (Some(cur), Some(cand)) => cand < cur,
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn semver_ordering_handles_prereleases_and_numeric_parts() {
        assert!(is_newer_version("0.1.0", "0.2.0"));
        assert!(is_newer_version("0.2.0", "0.10.0"));
        assert!(is_newer_version("1.0.0-alpha.1", "1.0.0-alpha.2"));
        assert!(is_newer_version("1.0.0-alpha.2", "1.0.0-beta.1"));
        assert!(is_newer_version("1.0.0-rc.1", "1.0.0"));
        assert!(!is_newer_version("1.0.0", "1.0.0"));
        assert!(!is_newer_version("1.2.0", "1.1.9"));
        assert!(is_major_bump("1.2.3", "2.0.0"));
        assert!(is_major_bump("0.9.0", "1.0.0"));
        assert!(!is_major_bump("0.1.0", "0.2.0"));
        assert!(is_pre_one_minor_bump("0.1.0", "0.2.0"));
        assert!(is_downgrade("0.2.0", "0.1.0"));
    }
}
