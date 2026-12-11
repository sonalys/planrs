//! Live-session demand signaling for database connection pools
//! (`NFR-RELIABILITY-043`).
//!
//! Transport handlers notify this port when interactive sessions (such as
//! WebSocket connections) open and close so the backing pool can pre-warm
//! connections while clients are connected and drain idle connections back to
//! zero when none remain.

use std::sync::Arc;

/// Receives live-session demand transitions from the transport layer.
pub trait PoolDemand: Send + Sync {
    /// Records that a live client session opened.
    fn session_opened(&self);

    /// Records that a live client session closed.
    fn session_closed(&self);
}

/// RAII guard that calls [`PoolDemand::session_opened`] on acquisition and
/// [`PoolDemand::session_closed`] on drop, including on early return,
/// cancellation, or panic.
pub struct SessionDemandGuard {
    demand: Option<Arc<dyn PoolDemand>>,
}

impl SessionDemandGuard {
    /// Acquires a demand guard for `demand`, signaling `session_opened`
    /// immediately when present.
    #[must_use]
    pub fn acquire(demand: Option<&Arc<dyn PoolDemand>>) -> Self {
        let demand = demand.map(Arc::clone);
        if let Some(ref demand) = demand {
            demand.session_opened();
        }
        Self { demand }
    }
}

impl Drop for SessionDemandGuard {
    fn drop(&mut self) {
        if let Some(ref demand) = self.demand {
            demand.session_closed();
        }
    }
}
