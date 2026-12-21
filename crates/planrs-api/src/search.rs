use std::collections::{BTreeSet, HashSet};

use serde::{Deserialize, Serialize};

use crate::{DocumentId, DocumentSummary, UserId};

pub const MAX_DOCUMENT_SEARCH_CHARS: usize = 200;
pub const MAX_DOCUMENT_SEARCH_TOKENS: usize = 8;
pub const DEFAULT_DOCUMENT_SEARCH_LIMIT: u32 = 20;
pub const MAX_DOCUMENT_SEARCH_LIMIT: u32 = 100;
pub const DEFAULT_SNIPPET_MAX_CHARS: usize = 160;
pub const SEARCH_USER_MARKER_PREFIX: &str = "[[@u:";
pub const SEARCH_GROUP_MARKER_PREFIX: &str = "[[@g:";
pub const SEARCH_DOC_MARKER_PREFIX: &str = "[[#d:";
pub const SEARCH_MARKER_SUFFIX: &str = "]]";

const MAX_TAG_MARKERS_PER_GROUP: usize = 64;
const MAX_TOKEN_MARKER_ALTS: usize = 32;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SearchMarker {
    User(UserId),
    Group(String),
    Document(DocumentId),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SearchTagKind {
    Mention,
    Reference,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SearchTagTerm {
    pub kind: SearchTagKind,
    pub term: String,
}

#[derive(Clone, Debug)]
pub struct SearchableUser<'a> {
    pub id: UserId,
    pub username: &'a str,
    pub first_name: Option<&'a str>,
    pub last_name: Option<&'a str>,
    pub groups: &'a [String],
}

#[derive(Clone, Debug)]
pub struct SearchableDocument<'a> {
    pub id: DocumentId,
    pub title: &'a str,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ParsedSearchQuery {
    pub raw: String,
    pub normalized: String,
    pub tokens: Vec<String>,
    pub tags: Vec<SearchTagTerm>,
    pub marker_groups: Vec<Vec<String>>,
    pub token_marker_alts: Vec<Vec<String>>,
}

impl ParsedSearchQuery {
    #[must_use]
    pub fn is_empty_search(&self) -> bool {
        self.tokens.is_empty() && self.tags.is_empty()
    }

    #[must_use]
    pub fn has_unresolvable_tag(&self) -> bool {
        !self.tags.is_empty()
            && self.marker_groups.len() == self.tags.len()
            && self.marker_groups.iter().any(Vec::is_empty)
    }
}

#[must_use]
pub fn canonical_search_group_name(name: &str) -> Option<String> {
    let normalized = name.trim().to_ascii_lowercase();
    if normalized.is_empty()
        || normalized
            .chars()
            .any(|ch| ch.is_whitespace() || ch == '[' || ch == ']')
    {
        return None;
    }
    if normalized == "all" {
        Some("member".to_owned())
    } else {
        Some(normalized)
    }
}

#[must_use]
pub fn format_user_search_marker(id: UserId) -> String {
    format!(
        "{SEARCH_USER_MARKER_PREFIX}{}{SEARCH_MARKER_SUFFIX}",
        id.as_uuid().simple()
    )
}

#[must_use]
pub fn format_group_search_marker(name: &str) -> Option<String> {
    canonical_search_group_name(name)
        .map(|group| format!("{SEARCH_GROUP_MARKER_PREFIX}{group}{SEARCH_MARKER_SUFFIX}"))
}

#[must_use]
pub fn format_mention_search_marker(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some(group) = trimmed.strip_prefix("group:") {
        return format_group_search_marker(group);
    }
    UserId::parse(trimmed).ok().map(format_user_search_marker)
}

#[must_use]
pub fn format_doc_search_marker(id: DocumentId) -> String {
    format!(
        "{SEARCH_DOC_MARKER_PREFIX}{}{SEARCH_MARKER_SUFFIX}",
        id.as_uuid().simple()
    )
}

#[must_use]
pub fn format_doc_search_marker_str(raw: &str) -> Option<String> {
    DocumentId::parse(raw.trim())
        .ok()
        .map(format_doc_search_marker)
}

#[must_use]
pub fn parse_search_marker(raw: &str) -> Option<SearchMarker> {
    let inner = raw.strip_suffix(SEARCH_MARKER_SUFFIX)?;
    if let Some(hex) = inner.strip_prefix(SEARCH_USER_MARKER_PREFIX) {
        return (hex.len() == 32 && hex.bytes().all(|b| b.is_ascii_hexdigit()))
            .then(|| UserId::parse(hex).ok().map(SearchMarker::User))
            .flatten();
    }
    if let Some(group) = inner.strip_prefix(SEARCH_GROUP_MARKER_PREFIX) {
        return canonical_search_group_name(group).map(SearchMarker::Group);
    }
    if let Some(hex) = inner.strip_prefix(SEARCH_DOC_MARKER_PREFIX) {
        return (hex.len() == 32 && hex.bytes().all(|b| b.is_ascii_hexdigit()))
            .then(|| DocumentId::parse(hex).ok().map(SearchMarker::Document))
            .flatten();
    }
    None
}

fn next_search_marker(text: &str) -> Option<(usize, usize, SearchMarker)> {
    let mut cursor = 0usize;
    while let Some(rel) = text[cursor..].find("[[") {
        let start = cursor + rel;
        let after_open = &text[start + 2..];
        if let Some(rel_close) = after_open.find(SEARCH_MARKER_SUFFIX) {
            let end = start + 2 + rel_close + SEARCH_MARKER_SUFFIX.len();
            if let Some(marker) = parse_search_marker(&text[start..end]) {
                return Some((start, end, marker));
            }
        }
        cursor = start + 2;
    }
    None
}

#[must_use]
pub fn collect_search_markers(text: &str) -> (Vec<UserId>, Vec<DocumentId>) {
    let mut user_ids = Vec::new();
    let mut seen_users = HashSet::new();
    let mut doc_ids = Vec::new();
    let mut seen_docs = HashSet::new();
    if !text.contains("[[") {
        return (user_ids, doc_ids);
    }
    let mut rest = text;
    while let Some((_, end, marker)) = next_search_marker(rest) {
        match marker {
            SearchMarker::User(uid) if seen_users.insert(uid) => user_ids.push(uid),
            SearchMarker::Document(did) if seen_docs.insert(did) => doc_ids.push(did),
            _ => {}
        }
        rest = &rest[end..];
    }
    (user_ids, doc_ids)
}

#[must_use]
pub fn strip_search_markers(text: &str) -> String {
    if !text.contains("[[") {
        return text.to_owned();
    }
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some((start, end, _)) = next_search_marker(rest) {
        out.push_str(&rest[..start]);
        out.push(' ');
        rest = &rest[end..];
    }
    out.push_str(rest);
    out
}

#[must_use]
pub fn resolve_search_markers<FU, FD>(
    text: &str,
    mut resolve_user: FU,
    mut resolve_doc: FD,
) -> String
where
    FU: FnMut(UserId) -> Option<String>,
    FD: FnMut(DocumentId) -> Option<String>,
{
    if !text.contains("[[") {
        return text.to_owned();
    }
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some((start, end, marker)) = next_search_marker(rest) {
        out.push_str(&rest[..start]);
        match marker {
            SearchMarker::User(uid) => {
                out.push('@');
                let label = resolve_user(uid);
                let trimmed = label.as_deref().map_or("", str::trim);
                out.push_str(if trimmed.is_empty() { "user" } else { trimmed });
            }
            SearchMarker::Group(group) => {
                out.push('@');
                out.push_str(&group);
            }
            SearchMarker::Document(did) => {
                out.push('#');
                let title = resolve_doc(did);
                let trimmed = title.as_deref().map_or("", str::trim);
                out.push_str(if trimmed.is_empty() { "page" } else { trimmed });
            }
        }
        rest = &rest[end..];
    }
    out.push_str(rest);
    out
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DocumentSearchScore {
    pub score: i32,
    pub matched_in_title: bool,
    pub matched_in_content: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DocumentSearchQuery {
    pub query: String,
    pub folder: Option<String>,
    pub include_subfolders: bool,
    pub limit: Option<u32>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct DocumentSearchHit {
    pub document: DocumentSummary,
    pub snippet: Option<String>,
    pub matched_in_title: bool,
    pub matched_in_content: bool,
    pub score: i32,
}

#[must_use]
pub fn clamp_document_search_limit(limit: Option<i32>) -> u32 {
    let max_i32 = i32::try_from(MAX_DOCUMENT_SEARCH_LIMIT).unwrap_or(100);
    limit.map_or(DEFAULT_DOCUMENT_SEARCH_LIMIT, |value| {
        u32::try_from(value.clamp(1, max_i32)).unwrap_or(DEFAULT_DOCUMENT_SEARCH_LIMIT)
    })
}

pub fn parse_document_search_query(
    raw: Option<&str>,
) -> Result<Option<ParsedSearchQuery>, &'static str> {
    let Some(trimmed) = raw.map(str::trim).filter(|value| !value.is_empty()) else {
        return Ok(None);
    };
    if trimmed.chars().count() > MAX_DOCUMENT_SEARCH_CHARS {
        return Err("Search query can be at most 200 characters long");
    }
    if trimmed.chars().any(char::is_control) {
        return Err("Search query cannot contain control characters");
    }
    let normalized = trimmed
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase();
    let mut tokens = Vec::new();
    let mut tags = Vec::new();
    for part in normalized.split_whitespace() {
        if tokens.len() + tags.len() >= MAX_DOCUMENT_SEARCH_TOKENS {
            break;
        }
        if let Some(rest) = part.strip_prefix('@') {
            let cleaned = rest.trim_end_matches(|ch: char| {
                !ch.is_alphanumeric() && !matches!(ch, '-' | '_' | ':')
            });
            if !cleaned.is_empty() {
                let tag = SearchTagTerm {
                    kind: SearchTagKind::Mention,
                    term: cleaned.to_owned(),
                };
                if !tags.contains(&tag) {
                    tags.push(tag);
                }
                continue;
            }
        } else if let Some(rest) = part.strip_prefix('#') {
            let cleaned = rest.trim_end_matches(|ch: char| {
                !ch.is_alphanumeric() && !matches!(ch, '-' | '_' | ':')
            });
            if !cleaned.is_empty() {
                let tag = SearchTagTerm {
                    kind: SearchTagKind::Reference,
                    term: cleaned.to_owned(),
                };
                if !tags.contains(&tag) {
                    tags.push(tag);
                }
                continue;
            }
        }
        let stripped = part.trim_matches(|ch: char| !ch.is_alphanumeric());
        let token = if stripped.is_empty() { part } else { stripped };
        if !token.is_empty() && !tokens.iter().any(|existing| existing == token) {
            tokens.push(token.to_owned());
        }
    }
    if tokens.is_empty() && tags.is_empty() {
        return Ok(None);
    }
    Ok(Some(ParsedSearchQuery {
        raw: trimmed.to_owned(),
        normalized,
        tokens,
        tags,
        marker_groups: Vec::new(),
        token_marker_alts: Vec::new(),
    }))
}

fn user_matches_search_term(user: &SearchableUser<'_>, term: &str, prefix_only: bool) -> bool {
    let username = user.username.trim().to_lowercase();
    let first = user.first_name.unwrap_or("").trim().to_lowercase();
    let last = user.last_name.unwrap_or("").trim().to_lowercase();
    let full = format!("{first} {last}").trim().to_owned();
    let allow_partial = term.chars().count() >= 2;
    [
        username.as_str(),
        first.as_str(),
        last.as_str(),
        full.as_str(),
    ]
    .into_iter()
    .filter(|field| !field.is_empty())
    .any(|field| {
        field == term
            || (allow_partial
                && if prefix_only {
                    field.starts_with(term)
                } else {
                    field.contains(term)
                })
    })
}

fn push_user_and_group_markers(markers: &mut BTreeSet<String>, user_id: UserId, groups: &[String]) {
    markers.insert(format_user_search_marker(user_id));
    if let Some(member) = format_group_search_marker("member") {
        markers.insert(member);
    }
    for group in groups {
        if let Some(marker) = format_group_search_marker(group) {
            markers.insert(marker);
        }
    }
}

pub fn expand_search_query_tags(
    query: &mut ParsedSearchQuery,
    users: &[SearchableUser<'_>],
    groups: &[&str],
    readable_docs: &[SearchableDocument<'_>],
    current_user_id: Option<UserId>,
) {
    let mut known_groups = BTreeSet::new();
    known_groups.insert("member".to_owned());
    for group in groups {
        if let Some(canonical) = canonical_search_group_name(group) {
            known_groups.insert(canonical);
        }
    }
    for user in users {
        for group in user.groups {
            if let Some(canonical) = canonical_search_group_name(group) {
                known_groups.insert(canonical);
            }
        }
    }

    query.marker_groups.clear();
    query.marker_groups.reserve(query.tags.len());
    for tag in &query.tags {
        let mut markers = BTreeSet::new();
        let term = tag.term.as_str();
        match tag.kind {
            SearchTagKind::Mention => {
                if let Some(raw_id) = term.strip_prefix("u:") {
                    if let Ok(uid) = UserId::parse(raw_id) {
                        let user_groups = users
                            .iter()
                            .find(|u| u.id == uid)
                            .map_or(&[][..], |u| u.groups);
                        push_user_and_group_markers(&mut markers, uid, user_groups);
                    }
                } else if let Some(raw_group) = term.strip_prefix("g:") {
                    if let Some(marker) = format_group_search_marker(raw_group) {
                        markers.insert(marker);
                    }
                } else {
                    if term == "me"
                        && let Some(me_id) = current_user_id
                    {
                        let user_groups = users
                            .iter()
                            .find(|u| u.id == me_id)
                            .map_or(&[][..], |u| u.groups);
                        push_user_and_group_markers(&mut markers, me_id, user_groups);
                    }
                    if let Ok(uid) = UserId::parse(term) {
                        let user_groups = users
                            .iter()
                            .find(|u| u.id == uid)
                            .map_or(&[][..], |u| u.groups);
                        push_user_and_group_markers(&mut markers, uid, user_groups);
                    }
                    for user in users {
                        if user_matches_search_term(user, term, false) {
                            push_user_and_group_markers(&mut markers, user.id, user.groups);
                        }
                    }
                    for group in &known_groups {
                        let allow_partial = term.chars().count() >= 2;
                        let alias_match = group == "member"
                            && (term == "all" || (allow_partial && "all".starts_with(term)));
                        if (group == term || alias_match || (allow_partial && group.contains(term)))
                            && let Some(marker) = format_group_search_marker(group)
                        {
                            markers.insert(marker);
                        }
                    }
                }
            }
            SearchTagKind::Reference => {
                let explicit_id = term
                    .strip_prefix("d:")
                    .and_then(|raw_id| DocumentId::parse(raw_id).ok())
                    .or_else(|| DocumentId::parse(term).ok());
                if let Some(did) = explicit_id {
                    if readable_docs.iter().any(|doc| doc.id == did) {
                        markers.insert(format_doc_search_marker(did));
                    }
                } else {
                    let term_is_ascii = term.is_ascii();
                    let term_chars: Vec<char> = term.chars().collect();
                    let mut title_lower = String::new();
                    let mut title_words = Vec::new();
                    let mut word_chars = Vec::new();
                    let mut title_chars = Vec::new();
                    let mut dl = DlScratch::default();
                    for doc in readable_docs {
                        to_lowercase_into(doc.title.trim(), &mut title_lower);
                        collect_word_ranges(&title_lower, &mut title_words);
                        if token_score(
                            term,
                            &term_chars,
                            term_is_ascii,
                            &title_lower,
                            &title_words,
                            false,
                            &mut word_chars,
                            &mut title_chars,
                            &mut dl,
                        )
                        .is_some()
                        {
                            markers.insert(format_doc_search_marker(doc.id));
                        }
                    }
                }
            }
        }
        let capped: Vec<String> = markers
            .into_iter()
            .take(MAX_TAG_MARKERS_PER_GROUP)
            .collect();
        query.marker_groups.push(capped);
    }

    query.token_marker_alts.clear();
    query.token_marker_alts.reserve(query.tokens.len());
    for token in &query.tokens {
        let mut alts = BTreeSet::new();
        for user in users {
            if user_matches_search_term(user, token, true) {
                alts.insert(format_user_search_marker(user.id));
            }
        }
        let allow_partial = token.chars().count() >= 2;
        for group in &known_groups {
            if (group == token || (allow_partial && group.starts_with(token)))
                && let Some(marker) = format_group_search_marker(group)
            {
                alts.insert(marker);
            }
        }
        query
            .token_marker_alts
            .push(alts.into_iter().take(MAX_TOKEN_MARKER_ALTS).collect());
    }
}

#[must_use]
pub const fn pack_trigram(a: char, b: char, c: char) -> u64 {
    ((a as u64) << 42) | ((b as u64) << 21) | (c as u64)
}

#[inline]
const fn pack_ascii_trigram(a: u8, b: u8, c: u8) -> u64 {
    ((a as u64) << 42) | ((b as u64) << 21) | (c as u64)
}

#[must_use]
pub const fn unpack_trigram(packed: u64) -> [char; 3] {
    let a = ((packed >> 42) & 0x1f_ffff) as u32;
    let b = ((packed >> 21) & 0x1f_ffff) as u32;
    let c = (packed & 0x1f_ffff) as u32;
    [
        match char::from_u32(a) {
            Some(ch) => ch,
            None => ' ',
        },
        match char::from_u32(b) {
            Some(ch) => ch,
            None => ' ',
        },
        match char::from_u32(c) {
            Some(ch) => ch,
            None => ' ',
        },
    ]
}

pub fn push_packed_trigrams(text: &str, out: &mut Vec<u64>) {
    if text.is_ascii() {
        let bytes = text.as_bytes();
        out.reserve(bytes.len());
        let mut p0 = b' ';
        let mut p1 = b' ';
        let mut in_word = false;
        for &byte in bytes {
            if byte.is_ascii_alphanumeric() {
                let lower = byte.to_ascii_lowercase();
                if !in_word {
                    p0 = b' ';
                    p1 = b' ';
                    in_word = true;
                }
                out.push(pack_ascii_trigram(p0, p1, lower));
                p0 = p1;
                p1 = lower;
            } else if in_word {
                out.push(pack_ascii_trigram(p0, p1, b' '));
                in_word = false;
            }
        }
        if in_word {
            out.push(pack_ascii_trigram(p0, p1, b' '));
        }
        return;
    }
    let mut p0 = ' ';
    let mut p1 = ' ';
    let mut in_word = false;
    for ch in text.chars() {
        if ch.is_alphanumeric() {
            if ch.is_ascii() {
                let lower = ch.to_ascii_lowercase();
                if !in_word {
                    p0 = ' ';
                    p1 = ' ';
                    in_word = true;
                }
                out.push(pack_trigram(p0, p1, lower));
                p0 = p1;
                p1 = lower;
            } else {
                for lower in ch.to_lowercase() {
                    if lower.is_alphanumeric() {
                        if !in_word {
                            p0 = ' ';
                            p1 = ' ';
                            in_word = true;
                        }
                        out.push(pack_trigram(p0, p1, lower));
                        p0 = p1;
                        p1 = lower;
                    } else if in_word {
                        out.push(pack_trigram(p0, p1, ' '));
                        in_word = false;
                    }
                }
            }
        } else if in_word {
            out.push(pack_trigram(p0, p1, ' '));
            in_word = false;
        }
    }
    if in_word {
        out.push(pack_trigram(p0, p1, ' '));
    }
}

#[must_use]
pub fn extract_packed_trigrams(text: &str) -> Vec<u64> {
    let mut out = Vec::new();
    push_packed_trigrams(text, &mut out);
    out.sort_unstable();
    out.dedup();
    out
}

#[must_use]
pub fn extract_trigram_keys(text: &str) -> Vec<[char; 3]> {
    extract_packed_trigrams(text)
        .into_iter()
        .map(unpack_trigram)
        .collect()
}

#[must_use]
pub fn extract_trigrams(text: &str) -> Vec<String> {
    extract_trigram_keys(text)
        .into_iter()
        .map(|[a, b, c]| {
            let mut tri = String::with_capacity(a.len_utf8() + b.len_utf8() + c.len_utf8());
            tri.push(a);
            tri.push(b);
            tri.push(c);
            tri
        })
        .collect()
}

fn max_edit_distance(token_chars: usize) -> usize {
    if token_chars < 3 {
        0
    } else if token_chars <= 4 {
        1
    } else if token_chars <= 8 {
        2
    } else {
        (token_chars / 4).min(3)
    }
}

#[derive(Default)]
struct DlScratch {
    prev_prev: Vec<usize>,
    prev: Vec<usize>,
    curr: Vec<usize>,
}

#[inline]
fn ascii_char_mask(bytes: &[u8]) -> u128 {
    let mut mask = 0u128;
    for &b in bytes {
        mask |= 1u128 << b;
    }
    mask
}

#[inline]
fn damerau_levenshtein_bounded_ascii(
    a: &[u8],
    mask_a: u128,
    b: &[u8],
    max_dist: usize,
    scratch: &mut DlScratch,
) -> Option<usize> {
    if a.len().abs_diff(b.len()) > max_dist {
        return None;
    }
    let mask_b = ascii_char_mask(b);
    if (mask_a & !mask_b).count_ones() as usize > max_dist
        || (mask_b & !mask_a).count_ones() as usize > max_dist
    {
        return None;
    }
    damerau_levenshtein_bounded_slice(a, b, max_dist, scratch)
}

fn damerau_levenshtein_bounded_slice<T: PartialEq + Copy>(
    a: &[T],
    b: &[T],
    max_dist: usize,
    scratch: &mut DlScratch,
) -> Option<usize> {
    let m = a.len();
    let n = b.len();
    if m.abs_diff(n) > max_dist {
        return None;
    }
    if m == 0 {
        return (n <= max_dist).then_some(n);
    }
    if n == 0 {
        return (m <= max_dist).then_some(m);
    }
    if max_dist == 1 && m >= 2 && n >= 2 {
        if a[0] != b[0] && a[1] != b[1] && a[0] != b[1] && a[1] != b[0] {
            return None;
        }
        if a[m - 1] != b[n - 1]
            && a[m - 2] != b[n - 2]
            && a[m - 1] != b[n - 2]
            && a[m - 2] != b[n - 1]
        {
            return None;
        }
    }
    if m <= 200 && n <= 63 && max_dist < 254 {
        let inf = u8::try_from(max_dist + 1).unwrap_or(u8::MAX);
        let mut rows = [[inf; 64]; 3];
        for (j, cell) in rows[0].iter_mut().enumerate().take(max_dist.min(n) + 1) {
            *cell = u8::try_from(j).unwrap_or(inf);
        }
        for i in 1..=m {
            let curr_idx = i % 3;
            let prev_idx = (i + 2) % 3;
            let prev_prev_idx = (i + 1) % 3;
            let j_lo = i.saturating_sub(max_dist).max(1);
            let j_hi = (i + max_dist).min(n);
            let mut row_min = if j_lo == 1 {
                let edge = u8::try_from(i).unwrap_or(inf);
                rows[curr_idx][0] = edge;
                edge
            } else {
                rows[curr_idx][j_lo - 1] = inf;
                inf
            };
            let ai = a[i - 1];
            for j in j_lo..=j_hi {
                let cost = u8::from(ai != b[j - 1]);
                let mut val = rows[prev_idx][j]
                    .min(rows[curr_idx][j - 1])
                    .saturating_add(1)
                    .min(rows[prev_idx][j - 1].saturating_add(cost));
                if i > 1 && j > 1 && ai == b[j - 2] && a[i - 2] == b[j - 1] {
                    val = val.min(rows[prev_prev_idx][j - 2].saturating_add(1));
                }
                rows[curr_idx][j] = val;
                if val < row_min {
                    row_min = val;
                }
            }
            if j_hi < n {
                rows[curr_idx][j_hi + 1] = inf;
            }
            if usize::from(row_min) > max_dist {
                return None;
            }
        }
        let distance = usize::from(rows[m % 3][n]);
        return (distance <= max_dist).then_some(distance);
    }

    let width = n + 1;
    let inf = max_dist + 1;
    scratch.prev_prev.clear();
    scratch.prev_prev.resize(width, inf);
    scratch.prev.clear();
    scratch.prev.resize(width, inf);
    scratch.curr.clear();
    scratch.curr.resize(width, inf);
    for (j, cell) in scratch
        .prev
        .iter_mut()
        .enumerate()
        .take(max_dist.min(n) + 1)
    {
        *cell = j;
    }
    for i in 1..=m {
        let j_lo = i.saturating_sub(max_dist).max(1);
        let j_hi = (i + max_dist).min(n);
        let mut row_min = if j_lo == 1 {
            scratch.curr[0] = i;
            i
        } else {
            scratch.curr[j_lo - 1] = inf;
            inf
        };
        let ai = a[i - 1];
        for j in j_lo..=j_hi {
            let cost = usize::from(ai != b[j - 1]);
            let mut val = (scratch.prev[j] + 1)
                .min(scratch.curr[j - 1] + 1)
                .min(scratch.prev[j - 1] + cost);
            if i > 1 && j > 1 && ai == b[j - 2] && a[i - 2] == b[j - 1] {
                val = val.min(scratch.prev_prev[j - 2] + 1);
            }
            scratch.curr[j] = val;
            if val < row_min {
                row_min = val;
            }
        }
        if j_hi < n {
            scratch.curr[j_hi + 1] = inf;
        }
        if row_min > max_dist {
            return None;
        }
        std::mem::swap(&mut scratch.prev_prev, &mut scratch.prev);
        std::mem::swap(&mut scratch.prev, &mut scratch.curr);
    }
    let distance = scratch.prev[n];
    (distance <= max_dist).then_some(distance)
}

fn to_lowercase_into(src: &str, dst: &mut String) {
    dst.clear();
    if src.is_ascii() {
        dst.push_str(src);
        dst.make_ascii_lowercase();
    } else {
        dst.reserve(src.len());
        for ch in src.chars() {
            for lower in ch.to_lowercase() {
                dst.push(lower);
            }
        }
    }
}

fn collect_word_ranges(text: &str, ranges: &mut Vec<(usize, usize)>) {
    ranges.clear();
    let mut start: Option<usize> = None;
    for (idx, ch) in text.char_indices() {
        if ch.is_alphanumeric() {
            if start.is_none() {
                start = Some(idx);
            }
        } else if let Some(s) = start.take() {
            ranges.push((s, idx));
        }
    }
    if let Some(s) = start {
        ranges.push((s, text.len()));
    }
}

fn subsequence_title_score(token_chars: &[char], title_chars: &[char]) -> Option<i32> {
    if token_chars.len() < 3 || title_chars.len() < token_chars.len() {
        return None;
    }
    let mut ti = 0usize;
    let mut first_pos = None;
    let mut last_pos = 0usize;
    for (idx, &ch) in title_chars.iter().enumerate() {
        if ch == token_chars[ti] {
            if first_pos.is_none() {
                first_pos = Some(idx);
            }
            last_pos = idx;
            ti += 1;
            if ti == token_chars.len() {
                break;
            }
        }
    }
    if ti != token_chars.len() {
        return None;
    }
    let start = first_pos?;
    let span = last_pos.saturating_sub(start) + 1;
    let max_span = token_chars.len().saturating_mul(2).saturating_add(3);
    (span <= max_span).then_some(32)
}

fn subsequence_title_score_ascii(token: &[u8], title: &[u8]) -> Option<i32> {
    if token.len() < 3 || title.len() < token.len() {
        return None;
    }
    let mut ti = 0usize;
    let mut first_pos = None;
    let mut last_pos = 0usize;
    for (idx, &byte) in title.iter().enumerate() {
        if byte == token[ti] {
            if first_pos.is_none() {
                first_pos = Some(idx);
            }
            last_pos = idx;
            ti += 1;
            if ti == token.len() {
                break;
            }
        }
    }
    if ti != token.len() {
        return None;
    }
    let start = first_pos?;
    let span = last_pos.saturating_sub(start) + 1;
    let max_span = token.len().saturating_mul(2).saturating_add(3);
    (span <= max_span).then_some(32)
}

#[allow(clippy::too_many_arguments)]
fn token_score(
    token: &str,
    token_chars: &[char],
    token_is_ascii: bool,
    text_lower: &str,
    word_ranges: &[(usize, usize)],
    allow_subsequence: bool,
    word_chars: &mut Vec<char>,
    title_chars: &mut Vec<char>,
    dl: &mut DlScratch,
) -> Option<i32> {
    if text_lower.is_empty() {
        return None;
    }
    let mut best: Option<i32> = None;
    for &(start, end) in word_ranges {
        let word = &text_lower[start..end];
        if word == token {
            return Some(100);
        }
        if word.starts_with(token) {
            best = Some(best.map_or(88, |prev| prev.max(88)));
        }
    }
    if let Some(score) = best {
        return Some(score);
    }
    if text_lower.contains(token) {
        return Some(76);
    }
    let token_len = if token_is_ascii {
        token.len()
    } else {
        token_chars.len()
    };
    let max_dist = max_edit_distance(token_len);
    if max_dist > 0 {
        let token_bytes = token.as_bytes();
        let token_mask = if token_is_ascii {
            ascii_char_mask(token_bytes)
        } else {
            0
        };
        for &(start, end) in word_ranges {
            let word = &text_lower[start..end];
            if token_is_ascii && word.is_ascii() {
                let wb = word.as_bytes();
                if wb.len() < 3 {
                    continue;
                }
                if let Some(dist) =
                    damerau_levenshtein_bounded_ascii(token_bytes, token_mask, wb, max_dist, dl)
                {
                    let dist_i32 = i32::try_from(dist).unwrap_or(3);
                    let candidate = (66 - dist_i32 * 18).max(15);
                    best = Some(best.map_or(candidate, |prev| prev.max(candidate)));
                    if dist == 1 {
                        break;
                    }
                } else if best.is_none_or(|prev| prev < 40)
                    && token_bytes.len() >= 4
                    && wb.len() > token_bytes.len()
                {
                    let prefix_end = (token_bytes.len() + 1).min(wb.len());
                    if damerau_levenshtein_bounded_ascii(
                        token_bytes,
                        token_mask,
                        &wb[..token_bytes.len()],
                        1,
                        dl,
                    )
                    .is_some()
                        || damerau_levenshtein_bounded_ascii(
                            token_bytes,
                            token_mask,
                            &wb[..prefix_end],
                            1,
                            dl,
                        )
                        .is_some()
                    {
                        best = Some(best.map_or(40, |prev| prev.max(40)));
                    }
                }
                continue;
            }
            word_chars.clear();
            word_chars.extend(word.chars());
            if word_chars.len() < 3 {
                continue;
            }
            if let Some(dist) =
                damerau_levenshtein_bounded_slice(token_chars, word_chars, max_dist, dl)
            {
                let dist_i32 = i32::try_from(dist).unwrap_or(3);
                let candidate = (66 - dist_i32 * 18).max(15);
                best = Some(best.map_or(candidate, |prev| prev.max(candidate)));
                if dist == 1 {
                    break;
                }
            } else if best.is_none_or(|prev| prev < 40)
                && token_chars.len() >= 4
                && word_chars.len() > token_chars.len()
            {
                let prefix_end = (token_chars.len() + 1).min(word_chars.len());
                if damerau_levenshtein_bounded_slice(
                    token_chars,
                    &word_chars[..token_chars.len()],
                    1,
                    dl,
                )
                .is_some()
                    || damerau_levenshtein_bounded_slice(
                        token_chars,
                        &word_chars[..prefix_end],
                        1,
                        dl,
                    )
                    .is_some()
                {
                    best = Some(best.map_or(40, |prev| prev.max(40)));
                }
            }
        }
    }
    if best.is_some() {
        return best;
    }
    if allow_subsequence {
        if token_is_ascii && text_lower.is_ascii() {
            return subsequence_title_score_ascii(token.as_bytes(), text_lower.as_bytes());
        }
        title_chars.clear();
        title_chars.extend(text_lower.chars());
        return subsequence_title_score(token_chars, title_chars);
    }
    None
}

fn strip_search_markers_into(text: &str, out: &mut String) {
    out.clear();
    let mut rest = text;
    while let Some((start, end, _)) = next_search_marker(rest) {
        out.push_str(&rest[..start]);
        out.push(' ');
        rest = &rest[end..];
    }
    out.push_str(rest);
}

pub fn collect_normalized_search_words(
    text: &str,
    words: &mut Vec<String>,
    markers: &mut Vec<String>,
) {
    if text.is_empty() {
        return;
    }
    let mut lower = String::new();
    to_lowercase_into(text, &mut lower);
    if lower.contains("[[") {
        let mut rest = lower.as_str();
        while let Some((start, end, _)) = next_search_marker(rest) {
            push_alnum_words(&rest[..start], words);
            markers.push(rest[start..end].to_owned());
            rest = &rest[end..];
        }
        push_alnum_words(rest, words);
    } else {
        push_alnum_words(&lower, words);
    }
}

fn push_alnum_words(text: &str, out: &mut Vec<String>) {
    let mut start: Option<usize> = None;
    for (idx, ch) in text.char_indices() {
        if ch.is_alphanumeric() {
            if start.is_none() {
                start = Some(idx);
            }
        } else if let Some(s) = start.take() {
            out.push(text[s..idx].to_owned());
        }
    }
    if let Some(s) = start {
        out.push(text[s..].to_owned());
    }
}

#[derive(Default)]
pub struct WordTokenMatcher {
    token_chars: Vec<char>,
    word_chars: Vec<char>,
    title_chars: Vec<char>,
    dl: DlScratch,
}

impl WordTokenMatcher {
    #[must_use]
    pub fn matches_word(&mut self, token: &str, word: &str) -> bool {
        if word.is_empty() || token.is_empty() {
            return false;
        }
        if word == token || word.starts_with(token) || word.contains(token) {
            return true;
        }
        let token_is_ascii = token.is_ascii();
        if token_is_ascii && word.is_ascii() {
            let tb = token.as_bytes();
            let wb = word.as_bytes();
            let max_dist = max_edit_distance(tb.len());
            if max_dist == 0 || wb.len() < 3 {
                return false;
            }
            let token_mask = ascii_char_mask(tb);
            if damerau_levenshtein_bounded_ascii(tb, token_mask, wb, max_dist, &mut self.dl)
                .is_some()
            {
                return true;
            }
            if tb.len() >= 4 && wb.len() > tb.len() {
                let prefix_end = (tb.len() + 1).min(wb.len());
                if damerau_levenshtein_bounded_ascii(
                    tb,
                    token_mask,
                    &wb[..tb.len()],
                    1,
                    &mut self.dl,
                )
                .is_some()
                    || damerau_levenshtein_bounded_ascii(
                        tb,
                        token_mask,
                        &wb[..prefix_end],
                        1,
                        &mut self.dl,
                    )
                    .is_some()
                {
                    return true;
                }
            }
            return false;
        }
        self.token_chars.clear();
        self.token_chars.extend(token.chars());
        self.word_chars.clear();
        self.word_chars.extend(word.chars());
        let max_dist = max_edit_distance(self.token_chars.len());
        if max_dist == 0 || self.word_chars.len() < 3 {
            return false;
        }
        if damerau_levenshtein_bounded_slice(
            &self.token_chars,
            &self.word_chars,
            max_dist,
            &mut self.dl,
        )
        .is_some()
        {
            return true;
        }
        if self.token_chars.len() >= 4 && self.word_chars.len() > self.token_chars.len() {
            let prefix_end = (self.token_chars.len() + 1).min(self.word_chars.len());
            if damerau_levenshtein_bounded_slice(
                &self.token_chars,
                &self.word_chars[..self.token_chars.len()],
                1,
                &mut self.dl,
            )
            .is_some()
                || damerau_levenshtein_bounded_slice(
                    &self.token_chars,
                    &self.word_chars[..prefix_end],
                    1,
                    &mut self.dl,
                )
                .is_some()
            {
                return true;
            }
        }
        false
    }

    #[must_use]
    pub fn matches_title_subsequence(&mut self, token: &str, title_lower: &str) -> bool {
        if token.is_ascii() && title_lower.is_ascii() {
            return subsequence_title_score_ascii(token.as_bytes(), title_lower.as_bytes())
                .is_some();
        }
        self.token_chars.clear();
        self.token_chars.extend(token.chars());
        self.title_chars.clear();
        self.title_chars.extend(title_lower.chars());
        subsequence_title_score(&self.token_chars, &self.title_chars).is_some()
    }
}

#[derive(Default)]
pub struct DocumentSearchScorer {
    title_lower: String,
    body_lower: String,
    body_plain_lower: String,
    title_words: Vec<(usize, usize)>,
    body_words: Vec<(usize, usize)>,
    token_chars: Vec<char>,
    word_chars: Vec<char>,
    title_chars: Vec<char>,
    dl: DlScratch,
}

impl DocumentSearchScorer {
    #[must_use]
    pub fn score(
        &mut self,
        query: &ParsedSearchQuery,
        title: &str,
        body: &str,
    ) -> Option<DocumentSearchScore> {
        if query.is_empty_search() || query.has_unresolvable_tag() {
            return None;
        }
        let trimmed_title = title.trim();
        if trimmed_title.is_empty() {
            self.title_lower.clear();
            self.title_words.clear();
        } else {
            to_lowercase_into(trimmed_title, &mut self.title_lower);
            collect_word_ranges(&self.title_lower, &mut self.title_words);
        }
        let body_has_markers = if body.is_empty() {
            self.body_lower.clear();
            self.body_plain_lower.clear();
            self.body_words.clear();
            false
        } else {
            to_lowercase_into(body, &mut self.body_lower);
            let has_markers = self.body_lower.contains("[[");
            if has_markers {
                strip_search_markers_into(&self.body_lower, &mut self.body_plain_lower);
                collect_word_ranges(&self.body_plain_lower, &mut self.body_words);
            } else {
                collect_word_ranges(&self.body_lower, &mut self.body_words);
            }
            has_markers
        };
        let body_plain: &str = if body_has_markers {
            self.body_plain_lower.as_str()
        } else {
            self.body_lower.as_str()
        };

        let mut total_score = 0i32;
        let mut matched_in_title = false;
        let mut matched_in_content = false;

        for (idx, token) in query.tokens.iter().enumerate() {
            let token_is_ascii = token.is_ascii();
            if !token_is_ascii || !self.title_lower.is_ascii() || !body_plain.is_ascii() {
                self.token_chars.clear();
                self.token_chars.extend(token.chars());
            }
            let title_match = token_score(
                token,
                &self.token_chars,
                token_is_ascii,
                &self.title_lower,
                &self.title_words,
                true,
                &mut self.word_chars,
                &mut self.title_chars,
                &mut self.dl,
            );
            let body_text_match = if body_plain.is_empty() {
                None
            } else {
                token_score(
                    token,
                    &self.token_chars,
                    token_is_ascii,
                    body_plain,
                    &self.body_words,
                    false,
                    &mut self.word_chars,
                    &mut self.title_chars,
                    &mut self.dl,
                )
            };
            let body_marker_match = (!self.body_lower.is_empty()
                && query.token_marker_alts.get(idx).is_some_and(|alts| {
                    alts.iter().any(|marker| self.body_lower.contains(marker))
                }))
            .then_some(95);
            let body_match = match (body_text_match, body_marker_match) {
                (Some(a), Some(b)) => Some(a.max(b)),
                (a, b) => a.or(b),
            };
            match (title_match, body_match) {
                (Some(t), Some(b)) => {
                    matched_in_title = true;
                    matched_in_content = true;
                    total_score += t * 3 + b / 2;
                }
                (Some(t), None) => {
                    matched_in_title = true;
                    total_score += t * 3;
                }
                (None, Some(b)) => {
                    matched_in_content = true;
                    total_score += b;
                }
                (None, None) => return None,
            }
        }

        if !query.tags.is_empty() {
            if query.marker_groups.len() == query.tags.len() {
                for group in &query.marker_groups {
                    let mut best_marker_score: Option<i32> = None;
                    for marker in group {
                        if self.body_lower.contains(marker) {
                            let weight = if marker.starts_with(SEARCH_GROUP_MARKER_PREFIX) {
                                90
                            } else {
                                120
                            };
                            best_marker_score =
                                Some(best_marker_score.map_or(weight, |prev| prev.max(weight)));
                        }
                    }
                    let score = best_marker_score?;
                    matched_in_content = true;
                    total_score += score;
                }
            } else {
                for tag in &query.tags {
                    let prefix = match tag.kind {
                        SearchTagKind::Mention => '@',
                        SearchTagKind::Reference => '#',
                    };
                    let needle = format!("{prefix}{}", tag.term);
                    let in_title = self.title_lower.contains(&needle);
                    let in_body = body_plain.contains(&needle);
                    if !in_title && !in_body {
                        return None;
                    }
                    if in_title {
                        matched_in_title = true;
                        total_score += 240;
                    }
                    if in_body {
                        matched_in_content = true;
                        total_score += 100;
                    }
                }
            }
        }

        if query.tags.is_empty() {
            if !self.title_lower.is_empty() {
                if self.title_lower == query.normalized {
                    total_score += 500;
                    matched_in_title = true;
                } else if self.title_lower.starts_with(&query.normalized) {
                    total_score += 300;
                    matched_in_title = true;
                } else if self.title_lower.contains(&query.normalized) {
                    total_score += 180;
                    matched_in_title = true;
                }
            }
            if !body_plain.is_empty() && body_plain.contains(&query.normalized) {
                total_score += 120;
                matched_in_content = true;
            }
        }

        Some(DocumentSearchScore {
            score: total_score,
            matched_in_title,
            matched_in_content,
        })
    }
}

#[must_use]
pub fn score_document_search(
    query: &ParsedSearchQuery,
    title: &str,
    body: &str,
) -> Option<DocumentSearchScore> {
    DocumentSearchScorer::default().score(query, title, body)
}

fn find_word_spans(text: &str) -> Vec<(usize, usize, String)> {
    let mut spans = Vec::new();
    let mut start: Option<usize> = None;
    for (idx, ch) in text.char_indices() {
        if ch.is_alphanumeric() {
            if start.is_none() {
                start = Some(idx);
            }
        } else if let Some(s) = start.take() {
            spans.push((s, idx, text[s..idx].to_lowercase()));
        }
    }
    if let Some(s) = start {
        spans.push((s, text.len(), text[s..].to_lowercase()));
    }
    spans
}

fn find_best_match_byte_range(body: &str, query: &ParsedSearchQuery) -> Option<(usize, usize)> {
    let spans = find_word_spans(body);
    if spans.is_empty() {
        return None;
    }

    if query.tokens.len() > 1 {
        for window in spans.windows(query.tokens.len()) {
            let exact_seq = window
                .iter()
                .zip(&query.tokens)
                .all(|((_, _, word), token)| word == token || word.starts_with(token));
            if exact_seq {
                let first = window.first()?.0;
                let last = window.last()?.1;
                return Some((first, last));
            }
        }
    }

    let mut ordered_tokens: Vec<&str> = query.tokens.iter().map(String::as_str).collect();
    ordered_tokens.sort_by_key(|token| std::cmp::Reverse(token.chars().count()));

    for token in &ordered_tokens {
        if let Some((start, end, _)) = spans.iter().find(|(_, _, word)| word == token) {
            return Some((*start, *end));
        }
    }
    for token in &ordered_tokens {
        if let Some((start, end, _)) = spans.iter().find(|(_, _, word)| word.starts_with(token)) {
            return Some((*start, *end));
        }
    }
    for token in &ordered_tokens {
        if let Some((start, end, _)) = spans.iter().find(|(_, _, word)| word.contains(token)) {
            return Some((*start, *end));
        }
    }

    let mut best: Option<(usize, usize, usize)> = None;
    let mut dl = DlScratch::default();
    let mut word_chars = Vec::new();
    for token in &ordered_tokens {
        let token_chars: Vec<char> = token.chars().collect();
        let max_dist = max_edit_distance(token_chars.len());
        if max_dist == 0 {
            continue;
        }
        for (start, end, word) in &spans {
            word_chars.clear();
            word_chars.extend(word.chars());
            if word_chars.len() < 3 {
                continue;
            }
            if let Some(dist) =
                damerau_levenshtein_bounded_slice(&token_chars, &word_chars, max_dist, &mut dl)
            {
                if best.is_none_or(|(_, _, prev)| dist < prev) {
                    best = Some((*start, *end, dist));
                    if dist == 1 {
                        return Some((*start, *end));
                    }
                }
            } else if token_chars.len() >= 4
                && word_chars.len() > token_chars.len()
                && best.is_none()
                && (damerau_levenshtein_bounded_slice(
                    &token_chars,
                    &word_chars[..token_chars.len()],
                    1,
                    &mut dl,
                )
                .is_some()
                    || damerau_levenshtein_bounded_slice(
                        &token_chars,
                        &word_chars[..(token_chars.len() + 1).min(word_chars.len())],
                        1,
                        &mut dl,
                    )
                    .is_some())
            {
                best = Some((*start, *end, 2));
            }
        }
    }

    best.map(|(start, end, _)| (start, end))
}

fn resolve_markers_with_best_span<FU, FD>(
    text: &str,
    query: &ParsedSearchQuery,
    mut resolve_user: FU,
    mut resolve_doc: FD,
) -> (String, Option<(usize, usize)>)
where
    FU: FnMut(UserId) -> Option<String>,
    FD: FnMut(DocumentId) -> Option<String>,
{
    if !text.contains("[[") {
        return (text.to_owned(), None);
    }
    let mut target_markers: HashSet<&str> = HashSet::new();
    for group in &query.marker_groups {
        for marker in group {
            target_markers.insert(marker.as_str());
        }
    }
    for alts in &query.token_marker_alts {
        for marker in alts {
            target_markers.insert(marker.as_str());
        }
    }

    let mut out = String::with_capacity(text.len());
    let mut best_span: Option<(usize, usize, u8)> = None;
    let mut rest = text;
    while let Some((start, end, marker)) = next_search_marker(rest) {
        out.push_str(&rest[..start]);
        let raw_lower = rest[start..end].to_ascii_lowercase();
        let resolved_start = out.len();
        let priority = match marker {
            SearchMarker::User(uid) => {
                out.push('@');
                let label = resolve_user(uid);
                let trimmed = label.as_deref().map_or("", str::trim);
                out.push_str(if trimmed.is_empty() { "user" } else { trimmed });
                2u8
            }
            SearchMarker::Group(group) => {
                out.push('@');
                out.push_str(&group);
                1u8
            }
            SearchMarker::Document(did) => {
                out.push('#');
                let title = resolve_doc(did);
                let trimmed = title.as_deref().map_or("", str::trim);
                out.push_str(if trimmed.is_empty() { "page" } else { trimmed });
                2u8
            }
        };
        let resolved_end = out.len();
        if target_markers.contains(raw_lower.as_str())
            && best_span.is_none_or(|(_, _, prev_priority)| priority > prev_priority)
        {
            best_span = Some((resolved_start, resolved_end, priority));
        }
        rest = &rest[end..];
    }
    out.push_str(rest);
    (out, best_span.map(|(s, e, _)| (s, e)))
}

#[must_use]
pub fn extract_search_snippet_resolved<FU, FD>(
    body: &str,
    query: &ParsedSearchQuery,
    max_chars: usize,
    resolve_user: FU,
    resolve_doc: FD,
) -> Option<String>
where
    FU: FnMut(UserId) -> Option<String>,
    FD: FnMut(DocumentId) -> Option<String>,
{
    let raw_trimmed = body.trim();
    if raw_trimmed.is_empty() {
        return None;
    }
    let (resolved, marker_span) =
        resolve_markers_with_best_span(raw_trimmed, query, resolve_user, resolve_doc);
    let trimmed = resolved.trim();
    if trimmed.is_empty() {
        return None;
    }
    let lead_trim = resolved.len() - resolved.trim_start().len();
    let adjusted_marker_span = marker_span.and_then(|(s, e)| {
        let ns = s.saturating_sub(lead_trim).min(trimmed.len());
        let ne = e.saturating_sub(lead_trim).min(trimmed.len());
        (ns < ne).then_some((ns, ne))
    });
    let max_chars = max_chars.max(40);
    let (match_start, match_end) = (!query.tokens.is_empty())
        .then(|| find_best_match_byte_range(trimmed, query))
        .flatten()
        .or(adjusted_marker_span)
        .or_else(|| {
            let trimmed_lower = trimmed.to_lowercase();
            query.tags.iter().find_map(|tag| {
                let prefix = match tag.kind {
                    SearchTagKind::Mention => '@',
                    SearchTagKind::Reference => '#',
                };
                let needle = format!("{prefix}{}", tag.term);
                trimmed_lower
                    .find(&needle)
                    .map(|start| (start, (start + needle.len()).min(trimmed.len())))
            })
        })?;
    let char_offsets: Vec<usize> = trimmed.char_indices().map(|(idx, _)| idx).collect();
    let total_chars = char_offsets.len();
    if total_chars <= max_chars {
        return Some(trimmed.to_owned());
    }

    let match_start_char = char_offsets.partition_point(|&offset| offset < match_start);
    let match_end_char = char_offsets
        .partition_point(|&offset| offset < match_end)
        .max(match_start_char + 1)
        .min(total_chars);
    let match_len = match_end_char.saturating_sub(match_start_char);
    let context_before = (max_chars.saturating_sub(match_len)) / 3;
    let mut win_start = match_start_char.saturating_sub(context_before);
    let win_end = (win_start + max_chars).min(total_chars);
    if win_end - win_start < max_chars {
        win_start = win_end.saturating_sub(max_chars);
    }

    let mut start_byte = char_offsets[win_start];
    let mut end_byte = if win_end < total_chars {
        char_offsets[win_end]
    } else {
        trimmed.len()
    };

    if start_byte > 0
        && let Some(rel) =
            trimmed[start_byte..match_start.max(start_byte)].find(char::is_whitespace)
    {
        let candidate = start_byte + rel;
        if let Some(next_non_ws) = trimmed[candidate..].find(|ch: char| !ch.is_whitespace()) {
            let shifted = candidate + next_non_ws;
            if shifted <= match_start {
                start_byte = shifted;
            }
        }
    }

    if end_byte < trimmed.len()
        && let Some(rel) = trimmed[match_end.min(end_byte)..end_byte].rfind(char::is_whitespace)
    {
        let candidate = match_end.min(end_byte) + rel;
        if candidate >= match_end {
            end_byte = candidate;
        }
    }

    let slice = trimmed[start_byte..end_byte].trim();
    if slice.is_empty() {
        return None;
    }
    let mut out = String::with_capacity(slice.len() + 6);
    if start_byte > 0 {
        out.push('…');
    }
    out.push_str(slice);
    if end_byte < trimmed.len() {
        out.push('…');
    }
    Some(out)
}

#[must_use]
pub fn extract_search_snippet(
    body: &str,
    query: &ParsedSearchQuery,
    max_chars: usize,
) -> Option<String> {
    extract_search_snippet_resolved(body, query, max_chars, |_| None, |_| None)
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct HighlightSegment {
    pub text: String,
    pub r#match: bool,
}

fn tokenize_unique_terms(raw: &str) -> Vec<String> {
    let mut seen = BTreeSet::new();
    let mut tokens = Vec::new();
    for part in raw.trim().to_lowercase().split_whitespace() {
        if part.is_empty() || !seen.insert(part.to_owned()) {
            continue;
        }
        tokens.push(part.to_owned());
        if tokens.len() >= MAX_DOCUMENT_SEARCH_TOKENS {
            break;
        }
    }
    tokens
}

fn is_ordered_subsequence(needle: &[char], haystack: &[char]) -> bool {
    let mut cursor = 0usize;
    for &ch in needle {
        let Some(offset) = haystack[cursor..].iter().position(|&c| c == ch) else {
            return false;
        };
        cursor += offset + 1;
    }
    true
}

fn candidate_max_fuzzy_distance(char_len: usize) -> usize {
    if char_len >= 7 {
        2
    } else {
        usize::from(char_len >= 4)
    }
}

#[expect(
    clippy::too_many_arguments,
    reason = "reuses scratch buffers across tokens without allocating per call"
)]
fn score_candidate_token(
    token: &str,
    token_chars: &[char],
    field_lower: &str,
    field_chars: &[char],
    words: &[(usize, usize)],
    allow_subsequence: bool,
    word_chars: &mut Vec<char>,
    scratch: &mut DlScratch,
) -> Option<i32> {
    if field_lower.is_empty() {
        return None;
    }
    if field_lower == token {
        return Some(120);
    }
    if field_lower.starts_with(token) {
        return Some(100);
    }
    let mut has_word_prefix = false;
    for &(start, end) in words {
        let word = &field_lower[start..end];
        if word == token {
            return Some(95);
        }
        if word.starts_with(token) {
            has_word_prefix = true;
        }
    }
    if has_word_prefix {
        return Some(85);
    }
    if field_lower.contains(token) {
        return Some(70);
    }
    let max_dist = candidate_max_fuzzy_distance(token_chars.len());
    if max_dist > 0 {
        let mut best_dist: Option<usize> = None;
        for &(start, end) in words {
            let word = &field_lower[start..end];
            let dist = if token.is_ascii() && word.is_ascii() {
                damerau_levenshtein_bounded_slice(
                    token.as_bytes(),
                    word.as_bytes(),
                    max_dist,
                    scratch,
                )
            } else {
                word_chars.clear();
                word_chars.extend(word.chars());
                damerau_levenshtein_bounded_slice(token_chars, word_chars, max_dist, scratch)
            };
            if let Some(d) = dist
                && best_dist.is_none_or(|prev| d < prev)
            {
                best_dist = Some(d);
                if d == 1 {
                    break;
                }
            }
        }
        if let Some(d) = best_dist {
            return Some(if d == 1 { 52 } else { 36 });
        }
    }
    if allow_subsequence
        && token_chars.len() >= 3
        && is_ordered_subsequence(token_chars, field_chars)
    {
        return Some(26);
    }
    None
}

#[must_use]
pub fn fuzzy_score_candidate(query: &str, title: &str, extra: &str) -> Option<i32> {
    let tokens = tokenize_unique_terms(query);
    if tokens.is_empty() {
        return Some(0);
    }
    let title_lower = title.to_lowercase();
    let extra_lower = extra.to_lowercase();
    let title_chars: Vec<char> = title_lower.chars().collect();
    let extra_chars: Vec<char> = extra_lower.chars().collect();
    let mut title_words = Vec::new();
    let mut extra_words = Vec::new();
    collect_word_ranges(&title_lower, &mut title_words);
    collect_word_ranges(&extra_lower, &mut extra_words);
    let mut word_chars = Vec::new();
    let mut scratch = DlScratch::default();
    let mut token_chars = Vec::new();

    let mut total: i32 = 0;
    for token in &tokens {
        token_chars.clear();
        token_chars.extend(token.chars());
        let title_score = score_candidate_token(
            token,
            &token_chars,
            &title_lower,
            &title_chars,
            &title_words,
            true,
            &mut word_chars,
            &mut scratch,
        );
        let extra_score = score_candidate_token(
            token,
            &token_chars,
            &extra_lower,
            &extra_chars,
            &extra_words,
            false,
            &mut word_chars,
            &mut scratch,
        );
        if title_score.is_none() && extra_score.is_none() {
            return None;
        }
        total += title_score.unwrap_or(0) * 3 + extra_score.unwrap_or(0);
    }

    let trimmed = query.trim().to_lowercase();
    if title_lower == trimmed {
        total += 180;
    } else if title_lower.starts_with(&trimmed) {
        total += 110;
    } else if title_lower.contains(&trimmed) {
        total += 60;
    }

    Some(total)
}

#[must_use]
pub fn resolve_search_highlight_terms(
    query: &str,
    users: &[SearchableUser<'_>],
    groups: &[&str],
    docs: &[SearchableDocument<'_>],
    current_user_id: Option<UserId>,
) -> Vec<String> {
    fn trim_tag(raw: &str) -> &str {
        raw.trim_end_matches(|ch: char| !(ch.is_alphanumeric() || matches!(ch, '_' | ':' | '-')))
    }
    let parts = tokenize_unique_terms(query);
    let mut extra = BTreeSet::new();
    let mut known_groups = BTreeSet::new();
    known_groups.insert("member".to_owned());
    for group in groups {
        if let Some(canonical) = canonical_search_group_name(group) {
            known_groups.insert(canonical);
        }
    }
    for user in users {
        for group in user.groups {
            if let Some(canonical) = canonical_search_group_name(group) {
                known_groups.insert(canonical);
            }
        }
    }
    let add_user_highlights = |target: &mut BTreeSet<String>, user: &SearchableUser<'_>| {
        let username = user.username.trim().to_lowercase();
        if !username.is_empty() {
            target.insert(format!("@{username}"));
        }
        target.insert("@member".to_owned());
        for group in user.groups {
            if let Some(canonical) = canonical_search_group_name(group) {
                target.insert(format!("@{canonical}"));
            }
        }
    };
    for part in &parts {
        if let Some(rest) = part.strip_prefix('@')
            && !rest.is_empty()
        {
            let term = trim_tag(rest);
            if term.is_empty() {
                continue;
            }
            if let Some(raw_id) = term.strip_prefix("u:") {
                if let Ok(uid) = UserId::parse(raw_id)
                    && let Some(user) = users.iter().find(|u| u.id == uid)
                {
                    add_user_highlights(&mut extra, user);
                }
                continue;
            }
            if let Some(raw_group) = term.strip_prefix("g:") {
                if let Some(canonical) = canonical_search_group_name(raw_group) {
                    extra.insert(format!("@{canonical}"));
                }
                continue;
            }
            if term == "me"
                && let Some(me_id) = current_user_id
                && let Some(me) = users.iter().find(|u| u.id == me_id)
            {
                add_user_highlights(&mut extra, me);
            }
            if term == "all" {
                extra.insert("@member".to_owned());
            }
            let parsed_uid = UserId::parse(term).ok();
            for user in users {
                if parsed_uid == Some(user.id) || user_matches_search_term(user, term, false) {
                    add_user_highlights(&mut extra, user);
                }
            }
            let allow_partial = term.chars().count() >= 2;
            for group in &known_groups {
                if group == term
                    || (allow_partial && group.contains(term))
                    || (group == "member" && allow_partial && "all".starts_with(term))
                {
                    extra.insert(format!("@{group}"));
                }
            }
        } else if let Some(rest) = part.strip_prefix('#')
            && !rest.is_empty()
        {
            let term = trim_tag(rest);
            if term.is_empty() {
                continue;
            }
            let explicit_id = term
                .strip_prefix("d:")
                .and_then(|raw_id| DocumentId::parse(raw_id).ok())
                .or_else(|| DocumentId::parse(term).ok());
            if let Some(did) = explicit_id
                && let Some(doc) = docs.iter().find(|d| d.id == did)
            {
                let title_lower = doc.title.trim().to_lowercase();
                if !title_lower.is_empty() {
                    extra.insert(format!("#{title_lower}"));
                }
                continue;
            }
            for doc in docs {
                let title_lower = doc.title.trim().to_lowercase();
                if !title_lower.is_empty() && title_lower.contains(term) {
                    extra.insert(format!("#{title_lower}"));
                }
            }
        }
    }
    extra.into_iter().collect()
}

#[must_use]
pub fn highlight_query_segments(
    text: &str,
    query: &str,
    extra_terms: &[String],
) -> Vec<HighlightSegment> {
    if text.is_empty() {
        return Vec::new();
    }
    let raw_base = tokenize_unique_terms(query);
    let single_base = raw_base.len() == 1;
    let mut combined = BTreeSet::new();
    for token in raw_base {
        if single_base || token.chars().count() >= 2 {
            combined.insert(token);
        }
    }
    for term in extra_terms {
        let normalized = term.trim().to_lowercase();
        if normalized.chars().count() >= 2 {
            combined.insert(normalized);
        }
    }
    let mut tokens: Vec<String> = combined.into_iter().collect();
    tokens.sort_by_key(|left| std::cmp::Reverse(left.chars().count()));
    if tokens.is_empty() {
        return vec![HighlightSegment {
            text: text.to_owned(),
            r#match: false,
        }];
    }

    let mut lower_chars: Vec<char> = Vec::with_capacity(text.len());
    let mut char_byte_spans: Vec<(usize, usize)> = Vec::with_capacity(text.len());
    for (byte_idx, ch) in text.char_indices() {
        let next_byte = byte_idx + ch.len_utf8();
        for lower_ch in ch.to_lowercase() {
            lower_chars.push(lower_ch);
            char_byte_spans.push((byte_idx, next_byte));
        }
    }

    let mut word_spans: Vec<(usize, usize, Vec<char>)> = Vec::new();
    let mut word_start: Option<usize> = None;
    for (byte_idx, ch) in text.char_indices() {
        if ch.is_alphanumeric() {
            if word_start.is_none() {
                word_start = Some(byte_idx);
            }
        } else if let Some(start) = word_start.take() {
            let chars: Vec<char> = text[start..byte_idx].to_lowercase().chars().collect();
            word_spans.push((start, byte_idx, chars));
        }
    }
    if let Some(start) = word_start {
        let chars: Vec<char> = text[start..].to_lowercase().chars().collect();
        word_spans.push((start, text.len(), chars));
    }

    let mut ranges: Vec<(usize, usize)> = Vec::new();
    let mut scratch = DlScratch::default();
    for token in &tokens {
        let needle: Vec<char> = token.chars().collect();
        let needle_len = needle.len();
        if needle_len == 0 {
            continue;
        }
        let mut matched_literal = false;
        let mut pos = 0usize;
        while pos + needle_len <= lower_chars.len() {
            if lower_chars[pos..pos + needle_len] == needle[..] {
                matched_literal = true;
                let byte_start = char_byte_spans[pos].0;
                let byte_end = char_byte_spans[pos + needle_len - 1].1;
                ranges.push((byte_start, byte_end));
                pos += 1;
            } else {
                pos += 1;
            }
        }
        if !matched_literal {
            let max_dist = candidate_max_fuzzy_distance(needle_len);
            if max_dist > 0 {
                let mut best_range: Option<(usize, usize)> = None;
                let mut best_dist = max_dist + 1;
                for (start, end, word_chars) in &word_spans {
                    if let Some(dist) = damerau_levenshtein_bounded_slice(
                        &needle,
                        word_chars,
                        max_dist,
                        &mut scratch,
                    ) && dist < best_dist
                    {
                        best_dist = dist;
                        best_range = Some((*start, *end));
                        if dist == 1 {
                            break;
                        }
                    }
                }
                if let Some(range) = best_range {
                    ranges.push(range);
                }
            }
        }
    }

    if ranges.is_empty() {
        return vec![HighlightSegment {
            text: text.to_owned(),
            r#match: false,
        }];
    }
    ranges.sort_by(|left, right| left.0.cmp(&right.0).then_with(|| right.1.cmp(&left.1)));
    let mut merged: Vec<(usize, usize)> = Vec::new();
    for (start, end) in ranges {
        if let Some(prev) = merged.last_mut()
            && start <= prev.1
        {
            if end > prev.1 {
                prev.1 = end;
            }
        } else {
            merged.push((start, end));
        }
    }

    let mut segments = Vec::new();
    let mut cursor = 0usize;
    for (start, end) in merged {
        if start > cursor {
            segments.push(HighlightSegment {
                text: text[cursor..start].to_owned(),
                r#match: false,
            });
        }
        segments.push(HighlightSegment {
            text: text[start..end].to_owned(),
            r#match: true,
        });
        cursor = end;
    }
    if cursor < text.len() {
        segments.push(HighlightSegment {
            text: text[cursor..].to_owned(),
            r#match: false,
        });
    }
    segments
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_normalizes_and_validates_queries() {
        assert_eq!(parse_document_search_query(None), Ok(None));
        assert_eq!(parse_document_search_query(Some("   ")), Ok(None));
        let parsed = parse_document_search_query(Some("  Q4   Budgt,  plan  plan "))
            .unwrap()
            .unwrap();
        assert_eq!(parsed.normalized, "q4 budgt, plan plan");
        assert_eq!(parsed.tokens, vec!["q4", "budgt", "plan"]);
        assert!(parse_document_search_query(Some(&"a".repeat(201))).is_err());
        assert!(parse_document_search_query(Some("ok\nbad")).is_err());
    }

    #[test]
    fn scores_exact_prefix_fuzzy_typos_and_weights_titles_higher() {
        let query = parse_document_search_query(Some("quaterly budgt"))
            .unwrap()
            .unwrap();
        let title_hit = score_document_search(&query, "Quarterly Budget", "Details here").unwrap();
        let body_hit = score_document_search(
            &query,
            "Finance Notes",
            "We reviewed the quarterly budget targets for engineering.",
        )
        .unwrap();
        assert!(title_hit.matched_in_title);
        assert!(body_hit.matched_in_content);
        assert!(title_hit.score > body_hit.score);

        let miss = score_document_search(&query, "Lunch Menu", "Sandwiches and soup");
        assert!(miss.is_none());
    }

    #[test]
    fn extracts_trigrams_and_unicode_safe_snippets() {
        let trigrams = extract_trigrams("Budget");
        assert!(trigrams.contains(&"  b".to_string()));
        assert!(trigrams.contains(&"bud".to_string()));
        assert!(trigrams.contains(&"get".to_string()));

        let query = parse_document_search_query(Some("trigram"))
            .unwrap()
            .unwrap();
        let body = format!(
            "{} Using Postgres trigram indexes speeds up fuzzy search across cafés and résumé pages. {}",
            "Intro ".repeat(25),
            "Outro ".repeat(25),
        );
        let snippet = extract_search_snippet(&body, &query, 100).unwrap();
        assert!(snippet.starts_with('…'));
        assert!(snippet.ends_with('…'));
        assert!(snippet.contains("trigram"));
    }

    #[test]
    fn expands_immutable_user_group_and_doc_ref_tags_and_resolves_snippets() {
        let bob = UserId::parse("0190a000-0000-7000-8000-000000000002").unwrap();
        let roadmap = DocumentId::parse("0190b000-0000-7000-8000-000000000010").unwrap();
        let bob_groups = vec!["engineering".to_owned(), "member".to_owned()];
        let users = vec![SearchableUser {
            id: bob,
            username: "robert",
            first_name: Some("Robert"),
            last_name: None,
            groups: &bob_groups,
        }];
        let docs = vec![SearchableDocument {
            id: roadmap,
            title: "2027 Strategy",
        }];

        let mut query = parse_document_search_query(Some("@robert"))
            .unwrap()
            .unwrap();
        assert!(query.tokens.is_empty());
        assert_eq!(query.tags.len(), 1);
        expand_search_query_tags(&mut query, &users, &["engineering", "member"], &docs, None);

        let direct_body = format!("Replying to {} here", format_user_search_marker(bob));
        let group_body = format!(
            "Update for {} team",
            format_group_search_marker("engineering").unwrap()
        );
        let all_body = format!(
            "Notice for {} everyone",
            format_group_search_marker("all").unwrap()
        );
        let other_body = format!(
            "Only {} team",
            format_group_search_marker("design").unwrap()
        );

        let direct_score = score_document_search(&query, "Notes", &direct_body).unwrap();
        let group_score = score_document_search(&query, "Notes", &group_body).unwrap();
        let all_score = score_document_search(&query, "Notes", &all_body).unwrap();
        assert!(direct_score.score > group_score.score);
        assert!(all_score.matched_in_content);
        assert!(score_document_search(&query, "Notes", &other_body).is_none());

        let snippet = extract_search_snippet_resolved(
            &direct_body,
            &query,
            160,
            |uid| (uid == bob).then(|| "robert".to_owned()),
            |_| None,
        )
        .unwrap();
        assert_eq!(snippet, "Replying to @robert here");

        let group_snippet =
            extract_search_snippet_resolved(&group_body, &query, 160, |_| None, |_| None).unwrap();
        assert_eq!(group_snippet, "Update for @engineering team");

        let mut ref_query = parse_document_search_query(Some("#strategy"))
            .unwrap()
            .unwrap();
        expand_search_query_tags(&mut ref_query, &users, &["member"], &docs, None);
        let ref_body = format!("See {} for milestones", format_doc_search_marker(roadmap));
        assert!(score_document_search(&ref_query, "Overview", &ref_body).is_some());
        let ref_snippet = extract_search_snippet_resolved(
            &ref_body,
            &ref_query,
            160,
            |_| None,
            |did| (did == roadmap).then(|| "2027 Strategy".to_owned()),
        )
        .unwrap();
        assert_eq!(ref_snippet, "See #2027 Strategy for milestones");

        let hex_noise_query = parse_document_search_query(Some("0190a000"))
            .unwrap()
            .unwrap();
        assert!(score_document_search(&hex_noise_query, "Notes", &direct_body).is_none());
    }

    #[test]
    fn banded_damerau_levenshtein_matches_reference_across_ascii_unicode_and_long_words() {
        fn reference(a: &[char], b: &[char], max_dist: usize) -> Option<usize> {
            let m = a.len();
            let n = b.len();
            if m.abs_diff(n) > max_dist {
                return None;
            }
            let mut prev_prev = vec![0usize; n + 1];
            let mut prev: Vec<usize> = (0..=n).collect();
            let mut curr = vec![0usize; n + 1];
            for i in 1..=m {
                curr[0] = i;
                for j in 1..=n {
                    let cost = usize::from(a[i - 1] != b[j - 1]);
                    let mut val = (prev[j] + 1).min(curr[j - 1] + 1).min(prev[j - 1] + cost);
                    if i > 1 && j > 1 && a[i - 1] == b[j - 2] && a[i - 2] == b[j - 1] {
                        val = val.min(prev_prev[j - 2] + 1);
                    }
                    curr[j] = val;
                }
                std::mem::swap(&mut prev_prev, &mut prev);
                std::mem::swap(&mut prev, &mut curr);
            }
            (prev[n] <= max_dist).then_some(prev[n])
        }

        let samples = [
            "",
            "a",
            "ab",
            "ba",
            "abc",
            "acb",
            "plan",
            "paln",
            "roadmap",
            "rodamap",
            "radmap",
            "quaterly",
            "quarterly",
            "budgt",
            "budget",
            "trigrm",
            "trigram",
            "café",
            "caef",
            "résumé",
            "resumé",
            "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaab",
        ];
        let mut scratch = DlScratch::default();
        for a in samples {
            let ac: Vec<char> = a.chars().collect();
            for b in samples {
                let bc: Vec<char> = b.chars().collect();
                for max_dist in 0..=3 {
                    let expected = reference(&ac, &bc, max_dist);
                    let got_chars =
                        damerau_levenshtein_bounded_slice(&ac, &bc, max_dist, &mut scratch);
                    assert_eq!(got_chars, expected, "chars ({a}, {b}, {max_dist})");
                    if a.is_ascii() && b.is_ascii() {
                        let got_bytes = damerau_levenshtein_bounded_slice(
                            a.as_bytes(),
                            b.as_bytes(),
                            max_dist,
                            &mut scratch,
                        );
                        assert_eq!(got_bytes, expected, "bytes ({a}, {b}, {max_dist})");
                    }
                }
            }
        }
    }

    #[test]
    fn scores_candidates_resolves_highlight_terms_and_segments_unicode_safely() {
        assert!(fuzzy_score_candidate("quaterly budgt", "Quarterly Budget Plan", "").is_some());
        assert!(fuzzy_score_candidate("aprn", "Appearance", "").is_some());
        assert!(fuzzy_score_candidate("nonexistent", "Quarterly Budget Plan", "").is_none());
        let title_hit = fuzzy_score_candidate("budget", "Quarterly Budget", "").unwrap();
        let extra_hit =
            fuzzy_score_candidate("budget", "Notes", "Quarterly budget review").unwrap();
        assert!(title_hit > extra_hit);

        let uid = UserId::parse("0190a000-0000-7000-8000-000000000002").unwrap();
        let did = DocumentId::parse("0190b000-0000-7000-8000-000000000010").unwrap();
        let groups_vec = vec!["engineering".to_owned(), "member".to_owned()];
        let users = [SearchableUser {
            id: uid,
            username: "robert",
            first_name: None,
            last_name: None,
            groups: &groups_vec,
        }];
        let docs = [SearchableDocument {
            id: did,
            title: "2027 Strategy",
        }];
        let extra = resolve_search_highlight_terms(
            "@robert #strategy",
            &users,
            &["engineering", "member"],
            &docs,
            None,
        );
        assert!(extra.contains(&"@robert".to_owned()));
        assert!(extra.contains(&"@engineering".to_owned()));
        assert!(extra.contains(&"@member".to_owned()));
        assert!(extra.contains(&"#2027 strategy".to_owned()));

        let unicode_segs = highlight_query_segments("İstanbul Budget", "budget", &[]);
        assert_eq!(
            unicode_segs,
            vec![
                HighlightSegment {
                    text: "İstanbul ".to_owned(),
                    r#match: false,
                },
                HighlightSegment {
                    text: "Budget".to_owned(),
                    r#match: true,
                },
            ]
        );
    }
}
