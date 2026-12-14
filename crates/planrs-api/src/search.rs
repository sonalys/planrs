use std::collections::BTreeSet;

use serde::{Deserialize, Serialize};

use crate::DocumentSummary;

pub const MAX_DOCUMENT_SEARCH_CHARS: usize = 200;
pub const MAX_DOCUMENT_SEARCH_TOKENS: usize = 8;
pub const DEFAULT_DOCUMENT_SEARCH_LIMIT: u32 = 20;
pub const MAX_DOCUMENT_SEARCH_LIMIT: u32 = 100;
pub const DEFAULT_SNIPPET_MAX_CHARS: usize = 160;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ParsedSearchQuery {
    pub raw: String,
    pub normalized: String,
    pub tokens: Vec<String>,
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
    for part in normalized.split_whitespace() {
        let stripped = part.trim_matches(|ch: char| !ch.is_alphanumeric());
        let token = if stripped.is_empty() { part } else { stripped };
        if !token.is_empty() && !tokens.iter().any(|existing| existing == token) {
            tokens.push(token.to_owned());
            if tokens.len() >= MAX_DOCUMENT_SEARCH_TOKENS {
                break;
            }
        }
    }
    if tokens.is_empty() {
        return Ok(None);
    }
    Ok(Some(ParsedSearchQuery {
        raw: trimmed.to_owned(),
        normalized,
        tokens,
    }))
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
    if query.tokens.is_empty() {
        return None;
    }
    let title_lower = title.trim().to_lowercase();
    let body_lower = body.to_lowercase();
    let title_words: Vec<&str> = title_lower
        .split(|ch: char| !ch.is_alphanumeric())
        .filter(|part| !part.is_empty())
        .collect();
    let body_words: Vec<&str> = body_lower
        .split(|ch: char| !ch.is_alphanumeric())
        .filter(|part| !part.is_empty())
        .collect();

    let mut total_score = 0i32;
    let mut matched_in_title = false;
    let mut matched_in_content = false;
    let mut token_chars = Vec::new();

    for token in &query.tokens {
        token_chars.clear();
        token_chars.extend(token.chars());
        let title_match = token_score(token, &token_chars, &title_lower, &title_words, true);
        let body_match = token_score(token, &token_chars, &body_lower, &body_words, false);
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
    if !body_lower.is_empty() && body_lower.contains(&query.normalized) {
        total_score += 120;
        matched_in_content = true;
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

#[must_use]
pub fn extract_search_snippet(
    body: &str,
    query: &ParsedSearchQuery,
    max_chars: usize,
) -> Option<String> {
    let trimmed = body.trim();
    if trimmed.is_empty() {
        return None;
    }
    let max_chars = max_chars.max(40);
    let (match_start, match_end) = find_best_match_byte_range(trimmed, query)?;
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
}
