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
                    let term_chars: Vec<char> = term.chars().collect();
                    for doc in readable_docs {
                        let title_lower = doc.title.trim().to_lowercase();
                        let title_words: Vec<&str> = title_lower
                            .split(|ch: char| !ch.is_alphanumeric())
                            .filter(|part| !part.is_empty())
                            .collect();
                        if token_score(term, &term_chars, &title_lower, &title_words, false)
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
pub fn extract_trigrams(text: &str) -> Vec<String> {
    let mut set = BTreeSet::new();
    let mut chars = Vec::new();
    for word in text
        .to_lowercase()
        .split(|ch: char| !ch.is_alphanumeric())
        .filter(|part| !part.is_empty())
    {
        chars.clear();
        chars.push(' ');
        chars.push(' ');
        chars.extend(word.chars());
        chars.push(' ');
        if chars.len() < 3 {
            continue;
        }
        for window in chars.windows(3) {
            let mut tri = String::with_capacity(6);
            tri.push(window[0]);
            tri.push(window[1]);
            tri.push(window[2]);
            set.insert(tri);
        }
    }
    set.into_iter().collect()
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

fn damerau_levenshtein_bounded(a: &[char], b: &[char], max_dist: usize) -> Option<usize> {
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
    let width = n + 1;
    let mut prev_prev = vec![0usize; width];
    let mut prev: Vec<usize> = (0..=n).collect();
    let mut curr = vec![0usize; width];
    for i in 1..=m {
        curr[0] = i;
        let mut row_min = curr[0];
        for j in 1..=n {
            let cost = usize::from(a[i - 1] != b[j - 1]);
            let mut val = (prev[j] + 1).min(curr[j - 1] + 1).min(prev[j - 1] + cost);
            if i > 1 && j > 1 && a[i - 1] == b[j - 2] && a[i - 2] == b[j - 1] {
                val = val.min(prev_prev[j - 2] + 1);
            }
            curr[j] = val;
            if val < row_min {
                row_min = val;
            }
        }
        if row_min > max_dist {
            return None;
        }
        std::mem::swap(&mut prev_prev, &mut prev);
        std::mem::swap(&mut prev, &mut curr);
    }
    let distance = prev[n];
    (distance <= max_dist).then_some(distance)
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

fn token_score(
    token: &str,
    token_chars: &[char],
    text_lower: &str,
    words: &[&str],
    allow_subsequence: bool,
) -> Option<i32> {
    if text_lower.is_empty() {
        return None;
    }
    let mut best: Option<i32> = None;
    for &word in words {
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
    let max_dist = max_edit_distance(token_chars.len());
    if max_dist > 0 {
        let mut word_chars = Vec::new();
        for &word in words {
            word_chars.clear();
            word_chars.extend(word.chars());
            if word_chars.len() < 3 {
                continue;
            }
            if let Some(dist) = damerau_levenshtein_bounded(token_chars, &word_chars, max_dist) {
                let dist_i32 = i32::try_from(dist).unwrap_or(3);
                let candidate = (66 - dist_i32 * 18).max(15);
                best = Some(best.map_or(candidate, |prev| prev.max(candidate)));
                if dist == 1 {
                    break;
                }
            } else if token_chars.len() >= 4 && word_chars.len() > token_chars.len() {
                let end = (token_chars.len() + 1).min(word_chars.len());
                if damerau_levenshtein_bounded(token_chars, &word_chars[..token_chars.len()], 1)
                    .is_some()
                    || damerau_levenshtein_bounded(token_chars, &word_chars[..end], 1).is_some()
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
        let title_chars: Vec<char> = text_lower.chars().collect();
        return subsequence_title_score(token_chars, &title_chars);
    }
    None
}

#[must_use]
pub fn score_document_search(
    query: &ParsedSearchQuery,
    title: &str,
    body: &str,
) -> Option<DocumentSearchScore> {
    if query.is_empty_search() || query.has_unresolvable_tag() {
        return None;
    }
    let title_lower = title.trim().to_lowercase();
    let body_raw_lower = body.to_lowercase();
    let body_plain_lower = strip_search_markers(&body_raw_lower);
    let title_words: Vec<&str> = title_lower
        .split(|ch: char| !ch.is_alphanumeric())
        .filter(|part| !part.is_empty())
        .collect();
    let body_words: Vec<&str> = body_plain_lower
        .split(|ch: char| !ch.is_alphanumeric())
        .filter(|part| !part.is_empty())
        .collect();

    let mut total_score = 0i32;
    let mut matched_in_title = false;
    let mut matched_in_content = false;
    let mut token_chars = Vec::new();

    for (idx, token) in query.tokens.iter().enumerate() {
        token_chars.clear();
        token_chars.extend(token.chars());
        let title_match = token_score(token, &token_chars, &title_lower, &title_words, true);
        let body_text_match =
            token_score(token, &token_chars, &body_plain_lower, &body_words, false);
        let body_marker_match = query
            .token_marker_alts
            .get(idx)
            .is_some_and(|alts| alts.iter().any(|marker| body_raw_lower.contains(marker)))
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
                    if body_raw_lower.contains(marker) {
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
                let in_title = title_lower.contains(&needle);
                let in_body = body_plain_lower.contains(&needle);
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
        if !title_lower.is_empty() {
            if title_lower == query.normalized {
                total_score += 500;
                matched_in_title = true;
            } else if title_lower.starts_with(&query.normalized) {
                total_score += 300;
                matched_in_title = true;
            } else if title_lower.contains(&query.normalized) {
                total_score += 180;
                matched_in_title = true;
            }
        }
        if !body_plain_lower.is_empty() && body_plain_lower.contains(&query.normalized) {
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
    for token in &ordered_tokens {
        let token_chars: Vec<char> = token.chars().collect();
        let max_dist = max_edit_distance(token_chars.len());
        if max_dist == 0 {
            continue;
        }
        let mut word_chars = Vec::new();
        for (start, end, word) in &spans {
            word_chars.clear();
            word_chars.extend(word.chars());
            if word_chars.len() < 3 {
                continue;
            }
            if let Some(dist) = damerau_levenshtein_bounded(&token_chars, &word_chars, max_dist) {
                if best.is_none_or(|(_, _, prev)| dist < prev) {
                    best = Some((*start, *end, dist));
                    if dist == 1 {
                        return Some((*start, *end));
                    }
                }
            } else if token_chars.len() >= 4
                && word_chars.len() > token_chars.len()
                && (damerau_levenshtein_bounded(&token_chars, &word_chars[..token_chars.len()], 1)
                    .is_some()
                    || damerau_levenshtein_bounded(
                        &token_chars,
                        &word_chars[..(token_chars.len() + 1).min(word_chars.len())],
                        1,
                    )
                    .is_some())
                && best.is_none()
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
}
