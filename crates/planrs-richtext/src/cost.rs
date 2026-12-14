use std::cell::Cell;

use serde_json::Value;

use crate::tree::Marks;

thread_local! {
    static WORK: Cell<usize> = const { Cell::new(0) };
}
pub(crate) fn charge(amount: usize) {
    WORK.with(|work| work.set(work.get().saturating_add(amount)));
}
#[doc(hidden)]
pub fn diff_work<R>(run: impl FnOnce() -> R) -> (R, usize) {
    let before = WORK.with(Cell::get);
    let result = run();
    (result, WORK.with(Cell::get).saturating_sub(before))
}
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
pub(crate) fn marks_size(marks: &Marks) -> usize {
    marks
        .iter()
        .map(|(key, value)| key.len() + value_size(value))
        .sum()
}
