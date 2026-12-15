use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::{CrdtDocument, CrdtError};

pub const RECURRING_TASK_BLOCK_TYPE: &str = "recurring_task";
pub const RECURRING_COMPLETION_BLOCK_TYPE: &str = "recurring_completion";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RecurringCompletion {
    pub id: String,
    pub count: u64,
    pub completed_by: String,
    pub completed_at: String,
    pub completed_at_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scheduled_for: Option<String>,
    pub conflict_count: usize,
}

fn parse_completion_block(block: &Value) -> Option<RecurringCompletion> {
    let object = block.as_object()?;
    if object.get("type").and_then(Value::as_str) != Some(RECURRING_COMPLETION_BLOCK_TYPE) {
        return None;
    }
    let id = object
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|id| !id.is_empty())?
        .to_owned();
    let count = object
        .get("count")
        .and_then(Value::as_u64)
        .filter(|count| *count >= 1)?;
    let completed_by = object
        .get("completedBy")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|user| !user.is_empty())?
        .to_owned();
    let completed_at = object
        .get("completedAt")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())?
        .to_owned();
    let completed_at_ms = chrono::DateTime::parse_from_rfc3339(&completed_at)
        .ok()?
        .timestamp_millis();
    let scheduled_for = object
        .get("scheduledFor")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty() && chrono::DateTime::parse_from_rfc3339(value).is_ok())
        .map(str::to_owned);
    Some(RecurringCompletion {
        id,
        count,
        completed_by,
        completed_at,
        completed_at_ms,
        scheduled_for,
        conflict_count: 0,
    })
}

fn fww_earlier(candidate: &RecurringCompletion, incumbent: &RecurringCompletion) -> bool {
    (candidate.completed_at_ms, candidate.id.as_str())
        < (incumbent.completed_at_ms, incumbent.id.as_str())
}

#[must_use]
pub fn resolve_recurring_completions(blocks: &[Value]) -> Vec<RecurringCompletion> {
    let mut winners: BTreeMap<u64, RecurringCompletion> = BTreeMap::new();
    for block in blocks {
        let Some(candidate) = parse_completion_block(block) else {
            continue;
        };
        match winners.get_mut(&candidate.count) {
            Some(incumbent) => {
                if fww_earlier(&candidate, incumbent) {
                    let conflict_count = incumbent.conflict_count + 1;
                    *incumbent = RecurringCompletion {
                        conflict_count,
                        ..candidate
                    };
                } else {
                    incumbent.conflict_count += 1;
                }
            }
            None => {
                winners.insert(candidate.count, candidate);
            }
        }
    }
    winners.into_values().collect()
}

impl CrdtDocument {
    pub fn recurring_completions(
        &self,
        task_id: &str,
    ) -> Result<Vec<RecurringCompletion>, CrdtError> {
        let blocks = self.blocks_inside(task_id)?;
        Ok(resolve_recurring_completions(&blocks))
    }
}
