//! Semantic version parsing and comparison for theme store update checks
//! (DR-0105, `FR-THEME-012`, `FR-THEME-015`).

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
    /// Parses a strict `SemVer` 2.0.0 string (`MAJOR.MINOR.PATCH[-pre][+build]`).
    pub fn parse(text: &str) -> Option<Self> {
        let trimmed = text.trim();
        if trimmed.is_empty() || trimmed.len() > 128 {
            return None;
        }
        let (without_build, build_opt) = match trimmed.split_once('+') {
            Some((left, build)) => (left, Some(build)),
            None => (trimmed, None),
        };
        if let Some(build) = build_opt
            && (build.is_empty()
                || build.split('.').any(|seg| {
                    seg.is_empty() || !seg.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
                }))
        {
            return None;
        }
        let (core, pre_str) = match without_build.split_once('-') {
            Some((core, pre)) if !pre.is_empty() => (core, Some(pre)),
            Some(_) => return None,
            None => (without_build, None),
        };
        let parse_num = |seg: &str| -> Option<u64> {
            if seg.is_empty()
                || (seg.len() > 1 && seg.starts_with('0'))
                || !seg.bytes().all(|b| b.is_ascii_digit())
            {
                return None;
            }
            seg.parse::<u64>().ok()
        };
        let mut parts = core.split('.');
        let major = parse_num(parts.next()?)?;
        let minor = parse_num(parts.next()?)?;
        let patch = parse_num(parts.next()?)?;
        if parts.next().is_some() {
            return None;
        }
        let pre = match pre_str {
            None => Vec::new(),
            Some(pre) => pre
                .split('.')
                .map(|ident| {
                    if ident.is_empty()
                        || !ident
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b == b'-')
                    {
                        return None;
                    }
                    if ident.bytes().all(|b| b.is_ascii_digit()) {
                        parse_num(ident).map(PreIdent::Numeric)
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

/// Compares two theme version strings by `SemVer` 2.0.0 when both parse,
/// falling back to lexicographical order otherwise.
#[must_use]
pub fn compare_versions(left: &str, right: &str) -> Ordering {
    match (SemVer::parse(left), SemVer::parse(right)) {
        (Some(a), Some(b)) => a.cmp(&b),
        _ => left.cmp(right),
    }
}

/// Whether `candidate` is strictly newer than `current` (`FR-THEME-012`).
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

/// Whether `candidate` is a `SemVer` major version increase over `current`.
#[must_use]
pub fn is_major_bump(current: &str, candidate: &str) -> bool {
    match (SemVer::parse(current), SemVer::parse(candidate)) {
        (Some(cur), Some(cand)) => cand.major > cur.major,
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
