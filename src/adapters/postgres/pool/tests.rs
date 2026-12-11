//! Deterministic unit tests for the demand-driven `PgPool` maintainer
//! (`NFR-RELIABILITY-043`, DR-0082).

use std::{
    collections::VecDeque,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU32, AtomicU64, AtomicUsize, Ordering},
    },
    time::Duration,
};

use tokio::sync::{Notify, Semaphore};

use super::{DemandShared, HELD_RELEASE_CAP, MaintainerSettings, PoolLifecycle, PoolOps};
use crate::ports::pool_demand::{PoolDemand, SessionDemandGuard};

#[derive(Clone)]
struct FakePool {
    inner: Arc<FakePoolInner>,
}

struct FakePoolInner {
    max_connections: u32,
    size: AtomicU32,
    idle: Mutex<VecDeque<u64>>,
    next_id: AtomicU64,
    semaphore: Arc<Semaphore>,
    connect_delay: Duration,
    fail_acquires: AtomicBool,
    close_started: Notify,
    close_gate: Mutex<Option<Arc<Notify>>>,
    closed_count: AtomicUsize,
    opened_count: AtomicUsize,
    acquire_attempts: AtomicUsize,
    pool_closed: AtomicBool,
    close_notify: Notify,
    shared: Arc<DemandShared>,
}

struct FakeConn {
    id: u64,
    pool: Arc<FakePoolInner>,
    closed: bool,
}

impl Drop for FakeConn {
    fn drop(&mut self) {
        if !self.closed {
            self.pool.idle.lock().unwrap().push_back(self.id);
            self.pool.semaphore.add_permits(1);
            self.pool.shared.record_release();
        }
    }
}

impl FakePool {
    fn new(
        max_connections: u32,
        initial_connections: u32,
        connect_delay: Duration,
        shared: Arc<DemandShared>,
    ) -> Self {
        let mut idle = VecDeque::new();
        for id in 1..=u64::from(initial_connections) {
            idle.push_back(id);
        }
        Self {
            inner: Arc::new(FakePoolInner {
                max_connections,
                size: AtomicU32::new(initial_connections),
                idle: Mutex::new(idle),
                next_id: AtomicU64::new(u64::from(initial_connections) + 1),
                semaphore: Arc::new(Semaphore::new(max_connections as usize)),
                connect_delay,
                fail_acquires: AtomicBool::new(false),
                close_started: Notify::new(),
                close_gate: Mutex::new(None),
                closed_count: AtomicUsize::new(0),
                opened_count: AtomicUsize::new(initial_connections as usize),
                acquire_attempts: AtomicUsize::new(0),
                pool_closed: AtomicBool::new(false),
                close_notify: Notify::new(),
                shared,
            }),
        }
    }

    fn closed_count(&self) -> usize {
        self.inner.closed_count.load(Ordering::Acquire)
    }

    fn opened_count(&self) -> usize {
        self.inner.opened_count.load(Ordering::Acquire)
    }

    fn acquire_attempts(&self) -> usize {
        self.inner.acquire_attempts.load(Ordering::Acquire)
    }

    fn strong_count(&self) -> usize {
        Arc::strong_count(&self.inner)
    }

    fn set_fail_acquires(&self, fail: bool) {
        self.inner.fail_acquires.store(fail, Ordering::Release);
    }

    fn set_close_gate(&self, gate: Option<Arc<Notify>>) {
        *self.inner.close_gate.lock().unwrap() = gate;
    }

    fn close_pool(&self) {
        self.inner.pool_closed.store(true, Ordering::Release);
        self.inner.close_notify.notify_waiters();
    }

    /// Simulates `SQLx`'s `max_lifetime` reaper removing `count` idle
    /// connections behind the maintainer's back.
    fn simulate_max_lifetime_reap(&self, count: usize) {
        let mut idle = self.inner.idle.lock().unwrap();
        for _ in 0..count {
            if idle.pop_front().is_some() {
                self.inner.size.fetch_sub(1, Ordering::AcqRel);
            }
        }
    }

    /// Simulates an application query checking out and releasing a connection
    /// (opening one if the pool is empty).
    async fn run_query(&self) {
        let conn = self.acquire().await.unwrap();
        drop(conn);
    }

    /// Simulates `concurrency` concurrent HTTP queries opening connections at
    /// once and releasing them together.
    async fn run_concurrent_queries(&self, concurrency: usize) {
        let mut held = Vec::with_capacity(concurrency);
        for _ in 0..concurrency {
            held.push(self.acquire().await.unwrap());
        }
        drop(held);
    }
}

impl PoolOps for FakePool {
    type Conn = FakeConn;

    fn size(&self) -> u32 {
        self.inner.size.load(Ordering::Acquire)
    }

    fn num_idle(&self) -> usize {
        self.inner.idle.lock().unwrap().len()
    }

    fn is_closed(&self) -> bool {
        self.inner.pool_closed.load(Ordering::Acquire)
    }

    fn try_acquire(&self) -> Option<Self::Conn> {
        if self.is_closed() {
            return None;
        }
        let permit = self.inner.semaphore.try_acquire().ok()?;
        let id = self.inner.idle.lock().unwrap().pop_front()?;
        permit.forget();
        Some(FakeConn {
            id,
            pool: Arc::clone(&self.inner),
            closed: false,
        })
    }

    fn acquire(&self) -> impl Future<Output = Result<Self::Conn, String>> + Send + 'static {
        let inner = Arc::clone(&self.inner);
        async move {
            inner.acquire_attempts.fetch_add(1, Ordering::AcqRel);
            if inner.pool_closed.load(Ordering::Acquire) {
                return Err("pool closed".to_string());
            }
            if inner.fail_acquires.load(Ordering::Acquire) {
                return Err("database unavailable".to_string());
            }
            let permit = inner
                .semaphore
                .clone()
                .acquire_owned()
                .await
                .map_err(|_| "semaphore closed".to_string())?;
            let idle_id = inner.idle.lock().unwrap().pop_front();
            if let Some(id) = idle_id {
                permit.forget();
                return Ok(FakeConn {
                    id,
                    pool: inner,
                    closed: false,
                });
            }
            let current = inner.size.fetch_add(1, Ordering::AcqRel);
            if current >= inner.max_connections {
                inner.size.fetch_sub(1, Ordering::AcqRel);
                return Err("max connections exceeded".to_string());
            }
            if !inner.connect_delay.is_zero() {
                // Decrement size if cancelled mid-connect, matching `SQLx`'s
                // `DecrementSizeGuard`.
                struct SizeGuard(Arc<FakePoolInner>);
                impl Drop for SizeGuard {
                    fn drop(&mut self) {
                        self.0.size.fetch_sub(1, Ordering::AcqRel);
                    }
                }
                let guard = SizeGuard(Arc::clone(&inner));
                tokio::time::sleep(inner.connect_delay).await;
                std::mem::forget(guard);
            }
            inner.opened_count.fetch_add(1, Ordering::AcqRel);
            let id = inner.next_id.fetch_add(1, Ordering::Relaxed);
            permit.forget();
            Ok(FakeConn {
                id,
                pool: inner,
                closed: false,
            })
        }
    }

    async fn close_conn(mut conn: Self::Conn) -> Result<(), String> {
        conn.pool.close_started.notify_waiters();
        let gate = conn.pool.close_gate.lock().unwrap().clone();
        if let Some(gate) = gate {
            gate.notified().await;
        }
        conn.closed = true;
        conn.pool.size.fetch_sub(1, Ordering::AcqRel);
        conn.pool.closed_count.fetch_add(1, Ordering::AcqRel);
        conn.pool.semaphore.add_permits(1);
        Ok(())
    }

    fn close_event(&self) -> impl Future<Output = ()> + Send {
        let inner = Arc::clone(&self.inner);
        async move {
            if inner.pool_closed.load(Ordering::Acquire) {
                return;
            }
            inner.close_notify.notified().await;
        }
    }
}

async fn settle() {
    for _ in 0..16 {
        tokio::task::yield_now().await;
    }
}

async fn advance(duration: Duration) {
    tokio::time::advance(duration).await;
    settle().await;
}

fn test_settings(warm_target: u32) -> MaintainerSettings {
    MaintainerSettings {
        warm_target,
        idle_timeout: Duration::from_secs(30),
        warm_check_interval: Duration::from_secs(60),
        warm_timeout: Duration::from_secs(5),
    }
}

// NFR-RELIABILITY-043
#[test]
fn demand_guard_tracks_nested_sessions_and_releases_on_drop() {
    let shared = Arc::new(DemandShared::new());
    let demand: Arc<dyn PoolDemand> = shared.clone();
    assert_eq!(shared.active_sessions(), 0);

    let none_guard = SessionDemandGuard::acquire(None);
    assert_eq!(shared.active_sessions(), 0);
    drop(none_guard);

    let first = SessionDemandGuard::acquire(Some(&demand));
    assert_eq!(shared.active_sessions(), 1);
    {
        let second = SessionDemandGuard::acquire(Some(&demand));
        assert_eq!(shared.active_sessions(), 2);
        drop(second);
    }
    assert_eq!(shared.active_sessions(), 1);
    drop(first);
    assert_eq!(shared.active_sessions(), 0);
}

// NFR-RELIABILITY-043
#[tokio::test(start_paused = true)]
async fn startup_connection_drains_to_zero_when_idle_and_rearms_after_cold_query() {
    let shared = Arc::new(DemandShared::new());
    let pool = FakePool::new(10, 1, Duration::ZERO, Arc::clone(&shared));
    let _lifecycle = PoolLifecycle::spawn_with(pool.clone(), shared, test_settings(6));
    settle().await;
    assert_eq!(pool.size(), 1);

    // Still open just before `idle_timeout`.
    advance(Duration::from_secs(29)).await;
    assert_eq!(pool.size(), 1);

    // Drains to 0 once `idle_timeout` elapses and parks.
    advance(Duration::from_secs(2)).await;
    assert_eq!(pool.size(), 0);
    assert_eq!(pool.num_idle(), 0);

    // A subsequent cold query wakes the parked maintainer, reuses its
    // connection during `idle_timeout`, and drains back to 0 afterwards.
    pool.run_query().await;
    settle().await;
    assert_eq!(pool.size(), 1);
    advance(Duration::from_secs(29)).await;
    assert_eq!(pool.size(), 1);
    advance(Duration::from_secs(2)).await;
    assert_eq!(pool.size(), 0);
}

// NFR-RELIABILITY-043
#[tokio::test(start_paused = true)]
async fn opening_session_warms_pool_and_grace_window_absorbs_reconnects() {
    let shared = Arc::new(DemandShared::new());
    let pool = FakePool::new(10, 0, Duration::ZERO, Arc::clone(&shared));
    let lifecycle = PoolLifecycle::spawn_with(pool.clone(), shared, test_settings(6));
    let demand = lifecycle.demand();
    settle().await;
    assert_eq!(pool.size(), 0);

    // First WebSocket session warms the pool to `warm_target`.
    let session_one = SessionDemandGuard::acquire(Some(&demand));
    settle().await;
    assert_eq!(pool.size(), 6);
    assert_eq!(pool.num_idle(), 6);

    // Overlapping sessions keep the pool warm until the last one closes.
    let session_two = SessionDemandGuard::acquire(Some(&demand));
    drop(session_one);
    advance(Duration::from_secs(120)).await;
    assert_eq!(pool.size(), 6);
    assert_eq!(pool.closed_count(), 0);

    // Closing the last session keeps connections warm during the grace window;
    // a reconnect inside the window cancels the drain.
    drop(session_two);
    advance(Duration::from_secs(15)).await;
    assert_eq!(pool.size(), 6);
    assert_eq!(pool.closed_count(), 0);

    let session_three = SessionDemandGuard::acquire(Some(&demand));
    advance(Duration::from_secs(60)).await;
    assert_eq!(pool.size(), 6);
    assert_eq!(pool.closed_count(), 0);

    // Once no session reconnects before the grace window expires, every idle
    // connection closes down to 0.
    drop(session_three);
    advance(Duration::from_secs(31)).await;
    assert_eq!(pool.size(), 0);
    assert_eq!(pool.num_idle(), 0);
    assert_eq!(pool.closed_count(), 6);
}

// NFR-RELIABILITY-043
#[tokio::test(start_paused = true)]
async fn warm_pool_tops_up_after_connection_rotation_while_session_open() {
    let shared = Arc::new(DemandShared::new());
    let pool = FakePool::new(10, 0, Duration::ZERO, Arc::clone(&shared));
    let lifecycle = PoolLifecycle::spawn_with(pool.clone(), shared, test_settings(5));
    let demand = lifecycle.demand();
    let _session = SessionDemandGuard::acquire(Some(&demand));
    settle().await;
    assert_eq!(pool.size(), 5);

    // Simulate `max_lifetime` reaping 2 idle connections.
    pool.simulate_max_lifetime_reap(2);
    assert_eq!(pool.size(), 3);

    advance(Duration::from_secs(61)).await;
    assert_eq!(pool.size(), 5);
    assert_eq!(pool.num_idle(), 5);
}

// NFR-RELIABILITY-043
#[tokio::test(start_paused = true)]
async fn warm_topup_releases_existing_idle_connections_immediately_during_slow_connects() {
    let shared = Arc::new(DemandShared::new());
    let connect_delay = HELD_RELEASE_CAP + Duration::from_millis(150);
    let pool = FakePool::new(10, 8, connect_delay, Arc::clone(&shared));
    let lifecycle = PoolLifecycle::spawn_with(pool.clone(), shared, test_settings(10));
    let demand = lifecycle.demand();
    settle().await;
    assert_eq!(pool.size(), 8);
    assert_eq!(pool.num_idle(), 8);

    // Opening a session starts 2 slow connects to reach 10, but the 8 healthy
    // idle connections must be released immediately (at t=0, well before
    // `HELD_RELEASE_CAP`) so live queries are never stalled.
    let _session = SessionDemandGuard::acquire(Some(&demand));
    settle().await;
    assert_eq!(pool.size(), 10);
    assert_eq!(pool.num_idle(), 8);

    // Live queries can acquire idle connections immediately while the 2 new
    // connects are still in flight.
    assert!(pool.try_acquire().is_some());

    // Once the slow connects finish, all 10 connections are idle and warm.
    advance(connect_delay + Duration::from_millis(10)).await;
    assert_eq!(pool.size(), 10);
    assert_eq!(pool.num_idle(), 10);
}

// NFR-RELIABILITY-043
#[tokio::test(start_paused = true)]
async fn warm_pool_handles_acquire_errors_and_timeouts_without_busy_looping() {
    let shared = Arc::new(DemandShared::new());
    let pool = FakePool::new(10, 2, Duration::ZERO, Arc::clone(&shared));
    pool.set_fail_acquires(true);
    let lifecycle = PoolLifecycle::spawn_with(pool.clone(), shared, test_settings(6));
    let demand = lifecycle.demand();
    settle().await;

    // Warm-up fails immediately against an unavailable DB, releases the 2 held
    // idle connections back to the pool, and does NOT busy-loop before
    // `warm_check_interval`.
    let _session = SessionDemandGuard::acquire(Some(&demand));
    settle().await;
    assert_eq!(pool.size(), 2);
    assert_eq!(pool.num_idle(), 2);
    let attempts_after_first = pool.acquire_attempts();
    assert_eq!(attempts_after_first, 4);

    advance(Duration::from_secs(30)).await;
    assert_eq!(pool.acquire_attempts(), attempts_after_first);

    // Once the DB recovers, the next `warm_check_interval` tops the pool up.
    pool.set_fail_acquires(false);
    advance(Duration::from_secs(31)).await;
    assert_eq!(pool.size(), 6);
    assert_eq!(pool.num_idle(), 6);

    // Also verify `warm_timeout`: slow connects that outlast `warm_timeout`
    // abort cleanly, release held connections, and wait for the next check.
    let shared2 = Arc::new(DemandShared::new());
    let slow_pool = FakePool::new(10, 1, Duration::from_secs(30), Arc::clone(&shared2));
    let lifecycle2 = PoolLifecycle::spawn_with(slow_pool.clone(), shared2, test_settings(4));
    let demand2 = lifecycle2.demand();
    let _session2 = SessionDemandGuard::acquire(Some(&demand2));
    settle().await;
    assert_eq!(slow_pool.size(), 4);
    assert_eq!(slow_pool.num_idle(), 1);

    advance(Duration::from_secs(6)).await;
    // Timed-out pending connects were dropped (decrementing size back to 1)
    // and the existing idle connection remains available.
    assert_eq!(slow_pool.size(), 1);
    assert_eq!(slow_pool.num_idle(), 1);
}

// NFR-RELIABILITY-043
#[tokio::test(start_paused = true)]
async fn cold_excess_idle_connections_trim_during_periodic_ticks_and_drain_when_quiet() {
    let shared = Arc::new(DemandShared::new());
    let pool = FakePool::new(10, 0, Duration::ZERO, Arc::clone(&shared));
    let _lifecycle = PoolLifecycle::spawn_with(pool.clone(), shared, test_settings(6));
    settle().await;

    // Cold HTTP burst opens 4 connections with no WebSocket open.
    pool.run_concurrent_queries(4).await;
    settle().await;
    assert_eq!(pool.size(), 4);
    assert_eq!(pool.num_idle(), 4);

    // Periodic 15s background ticks keep 1 connection busy enough to stay
    // alive, while the 3 excess connections trim after `idle_timeout`.
    advance(Duration::from_secs(15)).await;
    pool.run_query().await;
    settle().await;
    assert_eq!(pool.size(), 4);

    advance(Duration::from_secs(16)).await;
    assert_eq!(pool.size(), 1);
    assert_eq!(pool.num_idle(), 1);

    // Another tick reuses that single connection without opening a new one.
    let opened_before = pool.opened_count();
    advance(Duration::from_secs(10)).await;
    pool.run_query().await;
    settle().await;
    assert_eq!(pool.size(), 1);
    assert_eq!(pool.opened_count(), opened_before);

    // Once background queries stop for `idle_timeout`, the final connection
    // drains to 0.
    advance(Duration::from_secs(31)).await;
    assert_eq!(pool.size(), 0);
    assert_eq!(pool.num_idle(), 0);
}

// NFR-RELIABILITY-043
#[tokio::test(start_paused = true)]
async fn checked_out_connection_past_idle_timeout_drains_after_release() {
    let shared = Arc::new(DemandShared::new());
    let pool = FakePool::new(10, 1, Duration::ZERO, Arc::clone(&shared));
    let _lifecycle = PoolLifecycle::spawn_with(pool.clone(), shared, test_settings(4));
    settle().await;

    // Check out the single connection and hold it past `idle_timeout`.
    let checked_out = pool.acquire().await.unwrap();
    assert_eq!(pool.size(), 1);
    assert_eq!(pool.num_idle(), 0);

    advance(Duration::from_secs(35)).await;
    // Still checked out; maintainer waited cleanly without spinning or closing it.
    assert_eq!(pool.size(), 1);
    assert_eq!(pool.closed_count(), 0);

    // Release the connection; after `idle_timeout` it drains cleanly to 0.
    drop(checked_out);
    settle().await;
    assert_eq!(pool.size(), 1);
    assert_eq!(pool.num_idle(), 1);

    advance(Duration::from_secs(31)).await;
    assert_eq!(pool.size(), 0);
    assert_eq!(pool.num_idle(), 0);
}

// NFR-RELIABILITY-043
#[tokio::test(start_paused = true)]
async fn reconnecting_mid_drain_stops_draining_and_rewarms() {
    let shared = Arc::new(DemandShared::new());
    let pool = FakePool::new(10, 0, Duration::ZERO, Arc::clone(&shared));
    let lifecycle = PoolLifecycle::spawn_with(pool.clone(), shared, test_settings(5));
    let demand = lifecycle.demand();
    settle().await;

    let session = SessionDemandGuard::acquire(Some(&demand));
    settle().await;
    assert_eq!(pool.size(), 5);

    // Gate `close_conn` so we can deterministically reconnect while the very
    // first idle connection is mid-close.
    let gate = Arc::new(Notify::new());
    pool.set_close_gate(Some(Arc::clone(&gate)));
    drop(session);

    // Expire the grace window so `drain_idle` starts closing connection #1.
    let close_started = pool.inner.close_started.notified();
    tokio::pin!(close_started);
    close_started.as_mut().enable();
    advance(Duration::from_secs(31)).await;
    close_started.await;

    // A new WebSocket session arrives while connection #1 is mid-close.
    let reconnected = SessionDemandGuard::acquire(Some(&demand));
    pool.set_close_gate(None);
    gate.notify_waiters();
    settle().await;

    // Only that single in-flight close completed; the other 4 stayed open and
    // the pool re-warmed back to 5.
    assert_eq!(pool.closed_count(), 1);
    assert_eq!(pool.size(), 5);
    assert_eq!(pool.num_idle(), 5);

    drop(reconnected);
}

// NFR-RELIABILITY-043
#[tokio::test(start_paused = true)]
async fn zero_warm_target_never_prewarms_but_drains_when_idle() {
    let shared = Arc::new(DemandShared::new());
    let pool = FakePool::new(10, 1, Duration::ZERO, Arc::clone(&shared));
    let lifecycle = PoolLifecycle::spawn_with(pool.clone(), shared, test_settings(0));
    let demand = lifecycle.demand();
    settle().await;

    let session = SessionDemandGuard::acquire(Some(&demand));
    advance(Duration::from_secs(60)).await;
    assert_eq!(pool.size(), 1);
    assert_eq!(pool.opened_count(), 1);

    drop(session);
    advance(Duration::from_secs(31)).await;
    assert_eq!(pool.size(), 0);
}

// NFR-RELIABILITY-043
#[tokio::test(start_paused = true)]
async fn closing_session_mid_warmup_cancels_and_drains_to_zero() {
    let shared = Arc::new(DemandShared::new());
    let pool = FakePool::new(10, 0, Duration::from_millis(200), Arc::clone(&shared));
    let lifecycle = PoolLifecycle::spawn_with(pool.clone(), shared, test_settings(5));
    let demand = lifecycle.demand();
    settle().await;

    let session = SessionDemandGuard::acquire(Some(&demand));
    settle().await;
    advance(Duration::from_millis(50)).await;
    // All 5 connects are in flight (`size == 5`), none finished yet.
    assert_eq!(pool.size(), 5);
    assert_eq!(pool.num_idle(), 0);

    // Closing the session cancels in-flight warm-up acquires cleanly.
    drop(session);
    settle().await;
    assert_eq!(pool.size(), 0);

    advance(Duration::from_secs(31)).await;
    assert_eq!(pool.size(), 0);
}

// NFR-RELIABILITY-043
#[tokio::test(start_paused = true)]
async fn dropping_lifecycle_and_closing_pool_both_stop_maintainer_cleanly() {
    let shared = Arc::new(DemandShared::new());
    let pool = FakePool::new(10, 1, Duration::ZERO, Arc::clone(&shared));
    let lifecycle = PoolLifecycle::spawn_with(pool.clone(), shared, test_settings(4));
    settle().await;
    assert!(pool.strong_count() >= 2);

    drop(lifecycle);
    settle().await;
    assert_eq!(pool.strong_count(), 1);

    // Closing the pool directly also stops the maintainer while `PoolLifecycle`
    // is still held, even if a drain is mid-close against a stalled socket.
    let shared2 = Arc::new(DemandShared::new());
    let pool2 = FakePool::new(10, 2, Duration::ZERO, Arc::clone(&shared2));
    let gate = Arc::new(Notify::new());
    pool2.set_close_gate(Some(Arc::clone(&gate)));
    let _lifecycle2 = PoolLifecycle::spawn_with(pool2.clone(), shared2, test_settings(4));
    settle().await;
    assert!(pool2.strong_count() >= 2);

    // Enter `drain_idle` and stall inside `close_conn`.
    let close_started = pool2.inner.close_started.notified();
    tokio::pin!(close_started);
    close_started.as_mut().enable();
    advance(Duration::from_secs(31)).await;
    close_started.await;

    // Closing the pool terminates the maintainer immediately without waiting
    // for `CLOSE_CONN_TIMEOUT`.
    pool2.close_pool();
    settle().await;
    assert_eq!(pool2.strong_count(), 1);
}
