use std::collections::BTreeMap;
use std::sync::{LazyLock, Mutex};

use crate::engine::{self, Bindings};
const SAMPLES: [&str; 7] = ["()", "1", "1.5", "true", "\"a\"", "[1]", "#{}"];
const MAX_ARGS: usize = 3;
const MAX_REMEMBERED: usize = 256;

static REMEMBERED: LazyLock<Mutex<BTreeMap<String, bool>>> = LazyLock::new(Mutex::default);
pub(super) fn is_rhai_function(name: &str) -> bool {
    let remembered = REMEMBERED
        .lock()
        .ok()
        .and_then(|remembered| remembered.get(name).copied());
    if let Some(found) = remembered {
        return found;
    }
    let found = ask(name);
    if let Ok(mut remembered) = REMEMBERED.lock() {
        if remembered.len() >= MAX_REMEMBERED {
            remembered.clear();
        }
        remembered.insert(name.to_owned(), found);
    }
    found
}

fn ask(name: &str) -> bool {
    let mut bindings = Bindings::names(std::iter::empty());
    for count in 0..=MAX_ARGS {
        let mut choice = vec![0_usize; count];
        loop {
            let args: Vec<&str> = choice
                .iter()
                .filter_map(|sample| SAMPLES.get(*sample).copied())
                .collect();
            if answers(&mut bindings, name, &format!("{name}({})", args.join(", "))) {
                return true;
            }
            if !next(&mut choice) {
                break;
            }
        }
    }
    false
}
fn next(choice: &mut [usize]) -> bool {
    for digit in choice.iter_mut().rev() {
        *digit += 1;
        if *digit < SAMPLES.len() {
            return true;
        }
        *digit = 0;
    }
    false
}
fn answers(bindings: &mut Bindings, name: &str, expression: &str) -> bool {
    let Ok(ast) = engine::compile(bindings, expression) else {
        return false;
    };
    match engine::evaluate(bindings, &ast) {
        Ok(_) => true,
        Err(message) => !not_found(&message, name),
    }
}
fn not_found(message: &str, name: &str) -> bool {
    message
        .strip_prefix("Function not found: ")
        .and_then(|rest| rest.strip_prefix(name))
        .is_some_and(|rest| rest.starts_with([' ', '(']))
}

#[cfg(test)]
mod tests {
    use std::time::{Duration, Instant};

    use super::*;

    #[test]
    fn the_engines_own_functions_are_found() {
        for name in [
            "len",
            "to_upper",
            "sub_string",
            "pad",
            "range",
            "abs",
            "floor",
            "keys",
            "contains",
        ] {
            assert!(is_rhai_function(name), "{name}");
        }
    }

    #[test]
    fn other_names_are_not() {
        let started = Instant::now();
        for name in ["foo", "sleep", "parse_json", "lenn"] {
            assert!(!is_rhai_function(name), "{name}");
        }
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    #[test]
    fn only_the_name_itself_counts_as_not_found() {
        assert!(not_found(
            "Function not found: foo (i64) (line 1, position 1)",
            "foo"
        ));
        assert!(not_found("Function not found: foo ()", "foo"));
        assert!(!not_found("Function not found: foobar (i64)", "foo"));
        assert!(!not_found("Function not found: bar (i64)", "foo"));
        assert!(!not_found("Division by zero", "foo"));
    }
}
