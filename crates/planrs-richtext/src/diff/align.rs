//! Shortest edit script alignment (Myers' O(ND) with a bounded edit cap).

use crate::cost::charge;

/// How long the common start and end of two sequences are; together never
/// longer than the shorter one.
pub(super) fn common_ends<A, B>(
    old: &[A],
    new: &[B],
    same: impl Fn(&A, &B) -> bool,
) -> (usize, usize) {
    let shorter = old.len().min(new.len());
    let same = |a: &A, b: &B| {
        charge(1);
        same(a, b)
    };
    let prefix = old.iter().zip(new).take_while(|(a, b)| same(a, b)).count();
    let suffix = old
        .iter()
        .rev()
        .zip(new.iter().rev())
        .take(shorter - prefix)
        .take_while(|(a, b)| same(a, b))
        .count();
    (prefix, suffix)
}

/// [`align`] over bytes, for the test that it keeps a longest common
/// subsequence. Not an API.
#[doc(hidden)]
pub fn align_bytes(old: &[u8], new: &[u8], cap: usize) -> (Vec<(usize, usize)>, bool) {
    align(old, new, cap)
}

/// The pairs `(old, new)` a shortest edit script keeps, and whether the
/// script passed `cap` edits; then only the common start and end are kept.
pub(super) fn align<T: PartialEq>(old: &[T], new: &[T], cap: usize) -> (Vec<(usize, usize)>, bool) {
    let (prefix, suffix) = common_ends(old, new, |a, b| a == b);
    let old_middle = old.get(prefix..old.len() - suffix).unwrap_or(&[]);
    let new_middle = new.get(prefix..new.len() - suffix).unwrap_or(&[]);
    let mut pairs: Vec<(usize, usize)> = (0..prefix).map(|index| (index, index)).collect();
    let middle = myers(old_middle, new_middle, cap);
    let capped = middle.is_none();
    for (a, b) in middle.unwrap_or_default() {
        pairs.push((a + prefix, b + prefix));
    }
    let old_end = old.len() - suffix;
    let new_end = new.len() - suffix;
    pairs.extend((0..suffix).map(|index| (old_end + index, new_end + index)));
    (pairs, capped)
}

/// Myers' O(ND) shortest edit script: the matched pairs, or `None` when it
/// needs more than `cap` edits. Memory is O(D²) for the trace.
fn myers<T: PartialEq>(old: &[T], new: &[T], cap: usize) -> Option<Vec<(usize, usize)>> {
    let old_len = isize::try_from(old.len()).ok()?;
    let new_len = isize::try_from(new.len()).ok()?;
    let most = isize::try_from((old.len() + new.len()).min(cap)).ok()?;
    let offset = most + 1;
    let slot = |diagonal: isize| usize::try_from(diagonal + offset).unwrap_or(0);
    let mut frontier = vec![0isize; usize::try_from(2 * most + 3).ok()?];
    let mut trace: Vec<Vec<isize>> = Vec::new();
    for edits in 0..=most {
        let window = frontier
            .get(slot(-edits - 1)..=slot(edits + 1))
            .map_or_else(Vec::new, <[isize]>::to_vec);
        trace.push(window);
        let mut diagonal = -edits;
        while diagonal <= edits {
            let left = frontier.get(slot(diagonal - 1)).copied().unwrap_or(0);
            let right = frontier.get(slot(diagonal + 1)).copied().unwrap_or(0);
            let down = diagonal == -edits || (diagonal != edits && left < right);
            let mut x = if down { right } else { left + 1 };
            let mut y = x - diagonal;
            while x < old_len
                && y < new_len
                && y >= 0
                && old.get(usize::try_from(x).ok()?) == new.get(usize::try_from(y).ok()?)
            {
                charge(1);
                x += 1;
                y += 1;
            }
            charge(1);
            if let Some(cell) = frontier.get_mut(slot(diagonal)) {
                *cell = x;
            }
            if x >= old_len && y >= new_len {
                return Some(backtrack(&trace, old_len, new_len));
            }
            diagonal += 2;
        }
    }
    None
}

fn backtrack(trace: &[Vec<isize>], old_len: isize, new_len: isize) -> Vec<(usize, usize)> {
    let mut pairs = Vec::new();
    let mut x = old_len;
    let mut y = new_len;
    for (edits, window) in trace.iter().enumerate().rev() {
        let Ok(edits) = isize::try_from(edits) else {
            break;
        };
        let at = |diagonal: isize| {
            usize::try_from(diagonal + edits + 1)
                .ok()
                .and_then(|index| window.get(index))
                .copied()
                .unwrap_or(0)
        };
        let diagonal = x - y;
        let previous =
            if diagonal == -edits || (diagonal != edits && at(diagonal - 1) < at(diagonal + 1)) {
                diagonal + 1
            } else {
                diagonal - 1
            };
        let previous_x = at(previous);
        let previous_y = previous_x - previous;
        while x > previous_x && y > previous_y {
            x -= 1;
            y -= 1;
            if let (Ok(a), Ok(b)) = (usize::try_from(x), usize::try_from(y)) {
                pairs.push((a, b));
            }
        }
        if edits == 0 {
            break;
        }
        x = previous_x;
        y = previous_y;
    }
    pairs.reverse();
    pairs
}
