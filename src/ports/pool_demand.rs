use std::sync::Arc;
pub trait PoolDemand: Send + Sync {
    fn session_opened(&self);
    fn session_closed(&self);
}
pub struct SessionDemandGuard {
    demand: Option<Arc<dyn PoolDemand>>,
}

impl SessionDemandGuard {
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
