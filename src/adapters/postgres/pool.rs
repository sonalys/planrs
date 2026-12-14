#[cfg(test)]
mod tests;

use std::{
    future::Future,
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
    },
    task::Poll,
    time::Duration,
};

use futures_util::{StreamExt as _, poll, stream::FuturesUnordered};
use sqlx::{PgPool, Postgres, pool::PoolConnection};
use tokio::{
    sync::{Notify, watch},
    time::Instant,
};

use crate::ports::pool_demand::PoolDemand;
const CLOSE_CONN_TIMEOUT: Duration = Duration::from_secs(5);
const HELD_RELEASE_CAP: Duration = Duration::from_millis(50);
const MIN_WAIT: Duration = Duration::from_millis(1);
#[derive(Clone, Copy, Debug)]
pub(super) struct MaintainerSettings {
    pub(super) warm_target: u32,
    pub(super) idle_timeout: Duration,
    pub(super) warm_check_interval: Duration,
    pub(super) warm_timeout: Duration,
}
pub(super) struct DemandShared {
    active_sessions: AtomicUsize,
    started_at: Instant,
    last_release_us: AtomicU64,
    last_session_closed_us: AtomicU64,
    idle_watch_armed: AtomicBool,
    notify: Notify,
}

impl DemandShared {
    pub(super) fn new() -> Self {
        Self {
            active_sessions: AtomicUsize::new(0),
            started_at: Instant::now(),
            last_release_us: AtomicU64::new(0),
            last_session_closed_us: AtomicU64::new(0),
            idle_watch_armed: AtomicBool::new(true),
            notify: Notify::new(),
        }
    }

    fn elapsed_us(&self, now: Instant) -> u64 {
        u64::try_from(now.saturating_duration_since(self.started_at).as_micros())
            .unwrap_or(u64::MAX)
    }
    pub(super) fn mark_activity_now(&self) {
        let now_us = self.elapsed_us(Instant::now());
        self.last_release_us.store(now_us, Ordering::Release);
    }
    pub(super) fn record_release(&self) {
        self.mark_activity_now();
        if self.active_sessions.load(Ordering::Acquire) == 0
            && !self.idle_watch_armed.swap(true, Ordering::SeqCst)
        {
            self.notify.notify_one();
        }
    }

    fn has_demand(&self) -> bool {
        self.active_sessions.load(Ordering::Acquire) > 0
    }

    fn since_last_release(&self, now: Instant) -> Duration {
        let now_us = self.elapsed_us(now);
        let last_us = self.last_release_us.load(Ordering::Acquire);
        Duration::from_micros(now_us.saturating_sub(last_us))
    }

    fn last_session_closed_instant(&self) -> Instant {
        let closed_us = self.last_session_closed_us.load(Ordering::Acquire);
        self.started_at + Duration::from_micros(closed_us)
    }

    #[cfg(test)]
    fn active_sessions(&self) -> usize {
        self.active_sessions.load(Ordering::Acquire)
    }
}

impl PoolDemand for DemandShared {
    fn session_opened(&self) {
        if self.active_sessions.fetch_add(1, Ordering::AcqRel) == 0 {
            self.notify.notify_one();
        }
    }

    fn session_closed(&self) {
        let now_us = self.elapsed_us(Instant::now());
        self.last_session_closed_us
            .fetch_max(now_us, Ordering::Release);
        let previous = self
            .active_sessions
            .try_update(Ordering::AcqRel, Ordering::Acquire, |count| {
                Some(count.saturating_sub(1))
            })
            .unwrap_or(0);
        debug_assert!(
            previous > 0,
            "PoolDemand::session_closed called without a matching session_opened"
        );
        if previous == 1 {
            self.notify.notify_one();
        }
    }
}
pub(super) struct PoolLifecycle {
    shared: Arc<DemandShared>,
    stop_tx: watch::Sender<bool>,
}

impl PoolLifecycle {
    pub(super) fn spawn(
        pool: PgPool,
        shared: Arc<DemandShared>,
        settings: MaintainerSettings,
    ) -> Self {
        Self::spawn_with(pool, shared, settings)
    }

    fn spawn_with<P: PoolOps>(
        pool: P,
        shared: Arc<DemandShared>,
        settings: MaintainerSettings,
    ) -> Self {
        shared.mark_activity_now();
        let (stop_tx, stop_rx) = watch::channel(false);
        let task_shared = Arc::clone(&shared);
        tokio::spawn(async move {
            run_maintainer(pool, task_shared, settings, stop_rx).await;
        });
        Self { shared, stop_tx }
    }

    pub(super) fn demand(&self) -> Arc<dyn PoolDemand> {
        let shared: Arc<DemandShared> = Arc::clone(&self.shared);
        shared
    }
}

impl Drop for PoolLifecycle {
    fn drop(&mut self) {
        let _ = self.stop_tx.send(true);
    }
}
trait PoolOps: Clone + Send + Sync + 'static {
    type Conn: Send + 'static;

    fn size(&self) -> u32;
    fn num_idle(&self) -> usize;
    fn is_closed(&self) -> bool;
    fn try_acquire(&self) -> Option<Self::Conn>;
    fn acquire(&self) -> impl Future<Output = Result<Self::Conn, String>> + Send + 'static;
    fn close_conn(conn: Self::Conn) -> impl Future<Output = Result<(), String>> + Send;
    fn close_event(&self) -> impl Future<Output = ()> + Send;
}

impl PoolOps for PgPool {
    type Conn = PoolConnection<Postgres>;

    fn size(&self) -> u32 {
        Self::size(self)
    }

    fn num_idle(&self) -> usize {
        Self::num_idle(self)
    }

    fn is_closed(&self) -> bool {
        Self::is_closed(self)
    }

    fn try_acquire(&self) -> Option<Self::Conn> {
        Self::try_acquire(self)
    }

    fn acquire(&self) -> impl Future<Output = Result<Self::Conn, String>> + Send + 'static {
        let pool = self.clone();
        async move { pool.acquire().await.map_err(|error| error.to_string()) }
    }

    async fn close_conn(conn: Self::Conn) -> Result<(), String> {
        conn.close().await.map_err(|error| error.to_string())
    }

    fn close_event(&self) -> impl Future<Output = ()> + Send {
        let event = Self::close_event(self);
        async move {
            event.await;
        }
    }
}

async fn run_maintainer<P: PoolOps>(
    pool: P,
    shared: Arc<DemandShared>,
    settings: MaintainerSettings,
    mut stop_rx: watch::Receiver<bool>,
) {
    let mut was_warm = false;
    let mut excess_since: Option<Instant> = None;

    while !*stop_rx.borrow() && !pool.is_closed() {
        if shared.has_demand() {
            was_warm = true;
            excess_since = None;
            if settings.warm_target > 0 {
                warm_pool(
                    &pool,
                    settings.warm_target,
                    settings.warm_timeout,
                    &shared,
                    &mut stop_rx,
                )
                .await;
                if *stop_rx.borrow() || pool.is_closed() {
                    break;
                }
                if !shared.has_demand() {
                    continue;
                }
                let check_deadline = Instant::now() + settings.warm_check_interval.max(MIN_WAIT);
                if !wait_while_warm(&pool, &shared, &mut stop_rx, check_deadline).await {
                    break;
                }
            } else {
                tokio::select! {
                    biased;
                    changed = stop_rx.changed() => {
                        if changed.is_err() || *stop_rx.borrow() {
                            break;
                        }
                    }
                    () = pool.close_event() => break,
                    () = shared.notify.notified() => {}
                }
            }
            continue;
        }

        if was_warm {
            let grace_deadline = shared.last_session_closed_instant() + settings.idle_timeout;
            match wait_grace_window(&pool, &shared, &mut stop_rx, grace_deadline).await {
                GraceOutcome::Stop => break,
                GraceOutcome::Reconnected => continue,
                GraceOutcome::Expired => {}
            }
            was_warm = false;
            let closed = drain_idle(&pool, &shared, &mut stop_rx, 0).await;
            if closed > 0 {
                tracing::debug!(
                    closed,
                    remaining = pool.size(),
                    "Drained warm database connections after idle grace window"
                );
            }
            excess_since = None;
            shared.mark_activity_now();
            continue;
        }
        if pool.size() == 0 {
            excess_since = None;
            let notified = shared.notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            shared.idle_watch_armed.store(false, Ordering::SeqCst);
            if shared.has_demand() || pool.size() > 0 {
                shared.idle_watch_armed.store(true, Ordering::SeqCst);
                continue;
            }
            tokio::select! {
                biased;
                changed = stop_rx.changed() => {
                    if changed.is_err() || *stop_rx.borrow() {
                        break;
                    }
                }
                () = pool.close_event() => break,
                () = &mut notified => {}
            }
            shared.idle_watch_armed.store(true, Ordering::SeqCst);
            continue;
        }

        let now = Instant::now();
        let idle_for = shared.since_last_release(now);
        if idle_for >= settings.idle_timeout {
            let closed = drain_idle(&pool, &shared, &mut stop_rx, 0).await;
            if closed > 0 {
                tracing::debug!(
                    closed,
                    remaining = pool.size(),
                    "Drained idle database connections"
                );
            }
            excess_since = None;
            if pool.size() > 0
                && !shared.has_demand()
                && !*stop_rx.borrow()
                && !pool.is_closed()
                && !sleep_cold(&pool, &shared, &mut stop_rx, settings.idle_timeout).await
            {
                break;
            }
            continue;
        }
        if pool.num_idle() > 1 {
            let since = *excess_since.get_or_insert(now);
            if now.saturating_duration_since(since) >= settings.idle_timeout {
                let closed = drain_idle(&pool, &shared, &mut stop_rx, 1).await;
                if closed > 0 {
                    tracing::debug!(
                        closed,
                        remaining = pool.size(),
                        "Trimmed excess idle database connections"
                    );
                }
                excess_since = None;
                continue;
            }
        } else {
            excess_since = None;
        }

        let remaining_idle = settings.idle_timeout.saturating_sub(idle_for);
        let wait = match excess_since {
            Some(since) => {
                let remaining_excess = settings
                    .idle_timeout
                    .saturating_sub(now.saturating_duration_since(since));
                remaining_idle.min(remaining_excess)
            }
            None => remaining_idle,
        };
        if !sleep_cold(&pool, &shared, &mut stop_rx, wait).await {
            break;
        }
    }
}
async fn wait_while_warm<P: PoolOps>(
    pool: &P,
    shared: &DemandShared,
    stop_rx: &mut watch::Receiver<bool>,
    deadline: Instant,
) -> bool {
    loop {
        if !shared.has_demand() {
            return true;
        }
        let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
            return true;
        };
        if remaining.is_zero() {
            return true;
        }
        let sleep = tokio::time::sleep(remaining);
        tokio::pin!(sleep);
        tokio::select! {
            biased;
            changed = stop_rx.changed() => {
                if changed.is_err() || *stop_rx.borrow() {
                    return false;
                }
            }
            () = pool.close_event() => return false,
            () = shared.notify.notified() => {}
            () = &mut sleep => return true,
        }
    }
}

enum GraceOutcome {
    Stop,
    Reconnected,
    Expired,
}

async fn wait_grace_window<P: PoolOps>(
    pool: &P,
    shared: &DemandShared,
    stop_rx: &mut watch::Receiver<bool>,
    deadline: Instant,
) -> GraceOutcome {
    loop {
        if shared.has_demand() {
            return GraceOutcome::Reconnected;
        }
        let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
            return GraceOutcome::Expired;
        };
        if remaining.is_zero() {
            return GraceOutcome::Expired;
        }
        let sleep = tokio::time::sleep(remaining);
        tokio::pin!(sleep);
        tokio::select! {
            biased;
            changed = stop_rx.changed() => {
                if changed.is_err() || *stop_rx.borrow() {
                    return GraceOutcome::Stop;
                }
            }
            () = pool.close_event() => return GraceOutcome::Stop,
            () = shared.notify.notified() => {}
            () = &mut sleep => return GraceOutcome::Expired,
        }
    }
}
async fn sleep_cold<P: PoolOps>(
    pool: &P,
    shared: &DemandShared,
    stop_rx: &mut watch::Receiver<bool>,
    duration: Duration,
) -> bool {
    let sleep = tokio::time::sleep(duration.max(MIN_WAIT));
    tokio::pin!(sleep);
    tokio::select! {
        biased;
        changed = stop_rx.changed() => !(changed.is_err() || *stop_rx.borrow()),
        () = pool.close_event() => false,
        () = shared.notify.notified() => true,
        () = &mut sleep => true,
    }
}
async fn warm_pool<P: PoolOps>(
    pool: &P,
    warm_target: u32,
    warm_timeout: Duration,
    shared: &DemandShared,
    stop_rx: &mut watch::Receiver<bool>,
) {
    if pool.size() >= warm_target || !shared.has_demand() {
        return;
    }

    let mut held = Vec::new();
    while held.len() < warm_target as usize && pool.size() < warm_target {
        let Some(conn) = pool.try_acquire() else {
            break;
        };
        held.push(conn);
    }

    let needed = warm_target.saturating_sub(pool.size());
    if needed == 0 || !shared.has_demand() {
        return;
    }

    let mut pending: FuturesUnordered<_> = (0..needed).map(|_| pool.acquire()).collect();
    let mut held_released = false;
    while !held_released && pool.size() < warm_target {
        match poll!(pending.next()) {
            Poll::Ready(Some(result)) => match result {
                Ok(conn) => {
                    if pool.size() < warm_target {
                        held.push(conn);
                    } else {
                        drop(conn);
                    }
                }
                Err(error) => {
                    tracing::debug!(%error, "Database connection pool warm-up acquire failed");
                }
            },
            Poll::Ready(None) | Poll::Pending => break,
        }
    }
    if pool.size() >= warm_target {
        held.clear();
        held_released = true;
    }
    if pending.is_empty() {
        return;
    }

    let release_held = tokio::time::sleep(HELD_RELEASE_CAP);
    tokio::pin!(release_held);
    let deadline = tokio::time::sleep(warm_timeout.max(MIN_WAIT));
    tokio::pin!(deadline);
    let notified = shared.notify.notified();
    tokio::pin!(notified);

    while !pending.is_empty() {
        if !shared.has_demand() || *stop_rx.borrow() || pool.is_closed() {
            break;
        }
        tokio::select! {
            biased;
            changed = stop_rx.changed() => {
                if changed.is_err() || *stop_rx.borrow() {
                    break;
                }
            }
            () = pool.close_event() => break,
            () = &mut notified => {
                if !shared.has_demand() {
                    break;
                }
                notified.set(shared.notify.notified());
            }
            () = &mut deadline => {
                tracing::debug!(
                    size = pool.size(),
                    target = warm_target,
                    "Database connection pool warm-up timed out before reaching target"
                );
                break;
            }
            () = &mut release_held, if !held_released => {
                held.clear();
                held_released = true;
            }
            Some(result) = pending.next() => {
                match result {
                    Ok(conn) => {
                        if !held_released && pool.size() < warm_target {
                            held.push(conn);
                        } else {
                            drop(conn);
                        }
                    }
                    Err(error) => {
                        tracing::debug!(%error, "Database connection pool warm-up acquire failed");
                    }
                }
                if !held_released && pool.size() >= warm_target {
                    held.clear();
                    held_released = true;
                }
            }
        }
    }
}
async fn drain_idle<P: PoolOps>(
    pool: &P,
    shared: &DemandShared,
    stop_rx: &mut watch::Receiver<bool>,
    keep: usize,
) -> usize {
    let mut closed = 0;
    while pool.num_idle() > keep && !shared.has_demand() && !*stop_rx.borrow() && !pool.is_closed()
    {
        let Some(conn) = pool.try_acquire() else {
            break;
        };
        let close_fut = P::close_conn(conn);
        tokio::pin!(close_fut);
        let timeout = tokio::time::sleep(CLOSE_CONN_TIMEOUT);
        tokio::pin!(timeout);
        let stopped = tokio::select! {
            biased;
            changed = stop_rx.changed() => changed.is_err() || *stop_rx.borrow(),
            () = pool.close_event() => true,
            result = &mut close_fut => {
                if let Err(error) = result {
                    tracing::debug!(%error, "Failed to close idle database connection");
                }
                closed += 1;
                false
            }
            () = &mut timeout => {
                tracing::debug!("Timed out closing idle database connection");
                closed += 1;
                false
            }
        };
        if stopped {
            break;
        }
    }
    closed
}
