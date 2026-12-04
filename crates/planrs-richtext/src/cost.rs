//! A count of the core's work, for the tests that parsing and diffing are
//! linear in what they read (NFR-RELIABILITY-032, NFR-RELIABILITY-039).
//! Counted per thread; nothing reads it but [`crate::diff_work`].

use std::cell::Cell;

use serde_json::Value;

use crate::tree::Marks;

thread_local! {
    static WORK: Cell<usize> = const { Cell::new(0) };
}

/// Counts `amount` units of work.
pub(crate) fn charge(amount: usize) {
    WORK.with(|work| work.set(work.get().saturating_add(amount)));
}

/// Runs `run` and counts the work the diff and conform do in it: every
/// unit of text compared, every comparison of the edit script, every byte
/// of a block's key, and every byte of marks read or compared. The count
/// is never reset, so a measure inside another adds to it. For the tests,
/// not an API.
#[doc(hidden)]
pub fn diff_work<R>(run: impl FnOnce() -> R) -> (R, usize) {
    let before = WORK.with(Cell::get);
    let result = run();
    (result, WORK.with(Cell::get).saturating_sub(before))
}

/// About how many bytes a value takes in memory, walked with a stack of
/// its own: each JSON node at least a [`Value`], each object entry its key
/// and a [`String`] beside the node it holds, so a value of many empty
/// arrays or objects is charged what it takes, not what it spells.
pub(crate) fn value_size(value: &Value) -> usize {
    const NODE: usize = size_of::<Value>();
    const KEY: usize = size_of::<String>();
    let mut size = 0;
    let mut stack = vec![value];
    while let Some(value) = stack.pop() {
        size += NODE;
        match value {
            Value::String(text) => size += text.len(),
            Value::Array(items) => stack.extend(items),
            Value::Object(object) => {
                for (key, value) in object {
                    size += key.len() + KEY;
                    stack.push(value);
                }
            }
            _ => {}
        }
    }
    size
}

/// About how many bytes a run's marks take.
pub(crate) fn marks_size(marks: &Marks) -> usize {
    marks
        .iter()
        .map(|(key, value)| key.len() + value_size(value))
        .sum()
}
