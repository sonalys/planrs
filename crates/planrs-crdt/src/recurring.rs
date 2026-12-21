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

#[must_use]
pub fn resolve_recurring_completions(blocks: &[Value]) -> Vec<RecurringCompletion> {
    planrs_automation::resolve_completions(blocks)
        .into_iter()
        .map(|entry| RecurringCompletion {
            id: entry.id,
            count: entry.count,
            completed_by: entry.completed_by,
            completed_at: entry.completed_at,
            completed_at_ms: entry.completed_at_ms,
            scheduled_for: entry.scheduled_for,
            conflict_count: entry.conflict_count,
        })
        .collect()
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
