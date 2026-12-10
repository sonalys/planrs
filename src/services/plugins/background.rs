//! Supervises each installation's single persistent WebAssembly background
//! activity (`DR-0093`, `FR-PLUGIN-094`–`097`, `NFR-PLUGIN-003`).
//!
//! At most one instance of an installation's background activity runs locally
//! and cluster-wide across servers sharing one database via a leased
//! `plugin_background_state` row. Crashes back off exponentially up to a
//! 5-failure circuit breaker; configuration changes, toggles, upgrades, and
//! explicit admin restarts raise the installation's revision and converge
//! cleanly.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use chrono::{Duration as ChronoDuration, Utc};
use planrs_plugins::{
    BackgroundExit, BackgroundHost, DEFAULT_MIN_BACKGROUND_SLEEP, EmittedTrigger, Loaded, LogLevel,
    LogLine, LogSource, TriggerSubscription,
};
use tokio::sync::{mpsc, watch};
use uuid::Uuid;

use super::{LOG_TARGET, Plugins, trace_line};
use crate::ports::{
    error::RepositoryError,
    plugins::{BackgroundStatus, Installation, NewLogLine, PluginRepository, StorageChange},
};

/// Default cluster lease duration for an active background instance (`DR-0093`).
pub const DEFAULT_LEASE_TTL: Duration = Duration::from_secs(30);
/// Default heartbeat interval renewing the cluster lease.
pub const DEFAULT_HEARTBEAT_INTERVAL: Duration = Duration::from_secs(10);
/// Default periodic reconciliation interval catching changes made by other servers.
pub const DEFAULT_RECONCILE_INTERVAL: Duration = Duration::from_secs(5);
/// Default initial retry backoff after a failure (`FR-PLUGIN-096`).
pub const DEFAULT_INITIAL_BACKOFF: Duration = Duration::from_secs(1);
/// Default maximum retry backoff (`FR-PLUGIN-096`).
pub const DEFAULT_MAX_BACKOFF: Duration = Duration::from_secs(60);
/// Healthy runtime threshold after which consecutive failure counts reset.
pub const DEFAULT_HEALTHY_RESET_AFTER: Duration = Duration::from_secs(60);
/// Consecutive rapid failures before tripping the circuit breaker (`FR-PLUGIN-096`).
pub const DEFAULT_MAX_CONSECUTIVE_FAILURES: u32 = 5;
/// How long shutdown waits for a single background activity to stop cooperatively
/// before aborting its task.
pub const DEFAULT_SHUTDOWN_WAIT: Duration = Duration::from_secs(5);

/// Receives typed trigger events emitted by running plugin background activities
/// and supplies deduplicated active subscriptions to them
/// (`FR-PLUGIN-099`, `FR-AUTO-277`, `FR-AUTO-280`, `DR-0095`).
#[async_trait::async_trait]
pub trait TriggerDispatcher: Send + Sync {
    async fn dispatch(&self, installation_id: Uuid, event: EmittedTrigger);
    /// Returns deduplicated active trigger subscriptions for `installation_id`.
    async fn subscriptions(&self, installation_id: Uuid) -> Vec<TriggerSubscription> {
        let _ = installation_id;
        Vec::new()
    }
}

/// Tuning parameters for [`PluginBackgroundSupervisor`]; production uses
/// [`SupervisorConfig::default`], while tests can shorten intervals.
#[derive(Debug, Clone, Copy)]
pub struct SupervisorConfig {
    pub lease_ttl: Duration,
    pub heartbeat_interval: Duration,
    pub reconcile_interval: Duration,
    pub min_sleep: Duration,
    pub initial_backoff: Duration,
    pub max_backoff: Duration,
    pub healthy_reset_after: Duration,
    pub max_consecutive_failures: u32,
    pub shutdown_wait: Duration,
}

impl Default for SupervisorConfig {
    fn default() -> Self {
        Self {
            lease_ttl: DEFAULT_LEASE_TTL,
            heartbeat_interval: DEFAULT_HEARTBEAT_INTERVAL,
            reconcile_interval: DEFAULT_RECONCILE_INTERVAL,
            min_sleep: DEFAULT_MIN_BACKGROUND_SLEEP,
            initial_backoff: DEFAULT_INITIAL_BACKOFF,
            max_backoff: DEFAULT_MAX_BACKOFF,
            healthy_reset_after: DEFAULT_HEALTHY_RESET_AFTER,
            max_consecutive_failures: DEFAULT_MAX_CONSECUTIVE_FAILURES,
            shutdown_wait: DEFAULT_SHUTDOWN_WAIT,
        }
    }
}

/// Handle to a running [`PluginBackgroundSupervisor`].
pub struct PluginBackgroundHandle {
    stop: watch::Sender<bool>,
    task: tokio::task::JoinHandle<()>,
}

impl PluginBackgroundHandle {
    /// Signals all supervised background activities to stop, waits for clean
    /// exits and database lease releases, and joins the supervisor loop
    /// (`NFR-PLUGIN-003`).
    pub async fn stop(self) {
        let _ = self.stop.send(true);
        if let Err(error) = self.task.await {
            tracing::error!(
                target: LOG_TARGET,
                error = &error as &dyn std::error::Error,
                "The plugin background supervisor ended abnormally"
            );
        }
    }
}

struct ActiveTask {
    run_id: Uuid,
    revision: i64,
    stop_tx: watch::Sender<bool>,
    stop_status: Arc<Mutex<Option<BackgroundStatus>>>,
    handle: tokio::task::JoinHandle<()>,
}

#[derive(Debug)]
enum TaskOutcome {
    Stopped,
    Completed,
    LostLease,
    Failed { next_failures: u32, tripped: bool },
}

#[derive(Debug)]
struct TaskFinished {
    installation_id: Uuid,
    revision: i64,
    run_id: Uuid,
    outcome: TaskOutcome,
}

#[derive(Debug, Clone)]
struct RetryState {
    revision: i64,
    consecutive_failures: u32,
    next_retry_at: Option<tokio::time::Instant>,
    tripped: bool,
    completed: bool,
}

/// Supervises all enabled background plugin installations on a server.
pub struct PluginBackgroundSupervisor;

impl PluginBackgroundSupervisor {
    /// Spawns the supervisor loop and returns a handle to stop it cleanly on
    /// server shutdown.
    pub fn spawn(
        plugins: Arc<Plugins>,
        dispatcher: Arc<dyn TriggerDispatcher>,
        config: SupervisorConfig,
    ) -> PluginBackgroundHandle {
        let (stop_tx, stop_rx) = watch::channel(false);
        let task = tokio::spawn(run_supervisor(plugins, dispatcher, config, stop_rx));
        PluginBackgroundHandle {
            stop: stop_tx,
            task,
        }
    }
}

async fn run_supervisor(
    plugins: Arc<Plugins>,
    dispatcher: Arc<dyn TriggerDispatcher>,
    config: SupervisorConfig,
    mut stop_rx: watch::Receiver<bool>,
) {
    let owner_id = Uuid::now_v7();
    let notify = plugins.background_notifier();
    let (finished_tx, mut finished_rx) = mpsc::unbounded_channel::<TaskFinished>();
    let mut active: HashMap<Uuid, ActiveTask> = HashMap::new();
    let mut retries: HashMap<Uuid, RetryState> = HashMap::new();

    if !*stop_rx.borrow() {
        reconcile(
            &plugins,
            &dispatcher,
            owner_id,
            config,
            &finished_tx,
            &mut active,
            &mut retries,
        )
        .await;
    }

    loop {
        if *stop_rx.borrow() {
            break;
        }
        let next_wakeup = next_reconcile_instant(&retries, config.reconcile_interval);
        tokio::select! {
            biased;
            changed = stop_rx.changed() => {
                if changed.is_err() || *stop_rx.borrow() {
                    break;
                }
            }
            Some(finished) = finished_rx.recv() => {
                handle_finished(&finished, config, &mut active, &mut retries);
                while let Ok(more) = finished_rx.try_recv() {
                    handle_finished(&more, config, &mut active, &mut retries);
                }
                reconcile(
                    &plugins,
                    &dispatcher,
                    owner_id,
                    config,
                    &finished_tx,
                    &mut active,
                    &mut retries,
                )
                .await;
            }
            () = notify.notified() => {
                reconcile(
                    &plugins,
                    &dispatcher,
                    owner_id,
                    config,
                    &finished_tx,
                    &mut active,
                    &mut retries,
                )
                .await;
            }
            () = tokio::time::sleep_until(next_wakeup) => {
                reconcile(
                    &plugins,
                    &dispatcher,
                    owner_id,
                    config,
                    &finished_tx,
                    &mut active,
                    &mut retries,
                )
                .await;
            }
        }
    }

    // Graceful shutdown: stop all active tasks concurrently and release leases.
    futures_util::future::join_all(active.drain().map(|(id, task)| {
        let repository = plugins.repository().clone();
        async move {
            stop_active_task(
                &repository,
                id,
                owner_id,
                task,
                Some(BackgroundStatus::Stopped),
                config.shutdown_wait,
            )
            .await;
        }
    }))
    .await;
}

fn next_reconcile_instant(
    retries: &HashMap<Uuid, RetryState>,
    reconcile_interval: Duration,
) -> tokio::time::Instant {
    let default_next = tokio::time::Instant::now() + reconcile_interval;
    retries
        .values()
        .filter_map(|state| (!state.tripped && !state.completed).then_some(state.next_retry_at?))
        .fold(default_next, tokio::time::Instant::min)
}

fn backoff_duration(config: SupervisorConfig, consecutive_failures: u32) -> Duration {
    let shift = consecutive_failures.saturating_sub(1).min(10);
    let factor = 1_u32.checked_shl(shift).unwrap_or(u32::MAX);
    config
        .initial_backoff
        .saturating_mul(factor)
        .min(config.max_backoff)
}

fn handle_finished(
    finished: &TaskFinished,
    config: SupervisorConfig,
    active: &mut HashMap<Uuid, ActiveTask>,
    retries: &mut HashMap<Uuid, RetryState>,
) {
    let is_current = active
        .get(&finished.installation_id)
        .is_some_and(|task| task.run_id == finished.run_id);
    if !is_current {
        return;
    }
    active.remove(&finished.installation_id);
    match finished.outcome {
        TaskOutcome::Stopped | TaskOutcome::LostLease => {}
        TaskOutcome::Completed => {
            retries.insert(
                finished.installation_id,
                RetryState {
                    revision: finished.revision,
                    consecutive_failures: 0,
                    next_retry_at: None,
                    tripped: false,
                    completed: true,
                },
            );
        }
        TaskOutcome::Failed {
            next_failures,
            tripped,
        } => {
            let next_retry_at = (!tripped)
                .then(|| tokio::time::Instant::now() + backoff_duration(config, next_failures));
            retries.insert(
                finished.installation_id,
                RetryState {
                    revision: finished.revision,
                    consecutive_failures: next_failures,
                    next_retry_at,
                    tripped,
                    completed: false,
                },
            );
        }
    }
}

async fn stop_active_task(
    repository: &Arc<dyn PluginRepository>,
    installation_id: Uuid,
    owner_id: Uuid,
    task: ActiveTask,
    release_status: Option<BackgroundStatus>,
    shutdown_wait: Duration,
) {
    if let Some(status) = release_status
        && let Ok(mut guard) = task.stop_status.lock()
    {
        *guard = Some(status);
    }
    let _ = task.stop_tx.send(true);
    let mut handle = task.handle;
    if tokio::time::timeout(shutdown_wait, &mut handle)
        .await
        .is_err()
    {
        handle.abort();
        let _ = handle.await;
        if let Some(status) = release_status
            && let Err(error) = repository
                .release_background_lease(installation_id, owner_id, status, None, None, Utc::now())
                .await
        {
            tracing::warn!(
                target: LOG_TARGET,
                installation_id = %installation_id,
                error = &error as &dyn std::error::Error,
                "Failed to release plugin background lease after task abort"
            );
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn reconcile(
    plugins: &Arc<Plugins>,
    dispatcher: &Arc<dyn TriggerDispatcher>,
    owner_id: Uuid,
    config: SupervisorConfig,
    finished_tx: &mpsc::UnboundedSender<TaskFinished>,
    active: &mut HashMap<Uuid, ActiveTask>,
    retries: &mut HashMap<Uuid, RetryState>,
) {
    let repository = plugins.repository();
    let installations = match repository.list_installations().await {
        Ok(list) => list,
        Err(error) => {
            tracing::error!(
                target: LOG_TARGET,
                error = &error as &dyn std::error::Error,
                "Failed to list plugin installations for background reconciliation"
            );
            return;
        }
    };
    let by_id: HashMap<Uuid, Installation> = installations
        .into_iter()
        .map(|installation| (installation.id, installation))
        .collect();

    // 1. Stop tasks whose installation was removed, disabled, revoked, or changed revision.
    let to_stop: Vec<(Uuid, Option<BackgroundStatus>)> = active
        .iter()
        .filter_map(|(&id, task)| match by_id.get(&id) {
            None => Some((id, None)),
            Some(installation) if !installation.enabled => {
                Some((id, Some(BackgroundStatus::Disabled)))
            }
            Some(installation) if !installation.manifest.has_background() => {
                Some((id, Some(BackgroundStatus::Stopped)))
            }
            Some(installation) if !installation.limits.background_allowed => {
                Some((id, Some(BackgroundStatus::NotGranted)))
            }
            Some(installation) if installation.revision != task.revision => {
                Some((id, Some(BackgroundStatus::Restarting)))
            }
            Some(_) => None,
        })
        .collect();

    for (id, release_status) in to_stop {
        if let Some(task) = active.remove(&id) {
            stop_active_task(
                repository,
                id,
                owner_id,
                task,
                release_status,
                config.shutdown_wait,
            )
            .await;
        }
    }

    // 2. Drop stale retry/circuit-breaker states when an installation was removed
    //    or updated to a new revision (FR-PLUGIN-096).
    retries.retain(|id, state| {
        by_id
            .get(id)
            .is_some_and(|installation| installation.revision == state.revision)
    });

    // 3. Read current DB background states once to respect persisted circuit-breakers
    //    and avoid redundant claim attempts while another replica holds a live lease.
    let db_states: HashMap<Uuid, _> = match repository.list_background_states().await {
        Ok(states) => states
            .into_iter()
            .map(|state| (state.installation_id, state))
            .collect(),
        Err(error) => {
            tracing::warn!(
                target: LOG_TARGET,
                error = &error as &dyn std::error::Error,
                "Failed to read plugin background states"
            );
            HashMap::new()
        }
    };

    let now_instant = tokio::time::Instant::now();
    let now_utc = Utc::now();

    for installation in by_id.values() {
        if !installation.enabled
            || !installation.manifest.has_background()
            || !installation.limits.background_allowed
        {
            continue;
        }
        if active.contains_key(&installation.id) {
            continue;
        }
        if let Some(retry) = retries.get(&installation.id) {
            if retry.tripped || retry.completed {
                continue;
            }
            if retry.next_retry_at.is_some_and(|at| now_instant < at) {
                continue;
            }
        }
        if let Some(record) = db_states.get(&installation.id) {
            // Persisted circuit-breaker survives server restarts until admin intervenes.
            if record.status == BackgroundStatus::Failed && record.owner_id.is_none() {
                continue;
            }
            // Another server holds a live lease; skip load/claim until it expires.
            if record.owner_id.is_some_and(|holder| holder != owner_id)
                && record.lease_until.is_some_and(|until| until > now_utc)
            {
                continue;
            }
        }

        let loaded = match plugins.ensure_loaded(installation).await {
            Ok(loaded) => loaded,
            Err(why) => {
                tracing::warn!(
                    target: LOG_TARGET,
                    installation_id = %installation.id,
                    plugin = installation.name,
                    "{why}"
                );
                continue;
            }
        };
        if !loaded.has_background() {
            continue;
        }

        let claim_now = Utc::now();
        let lease_until = claim_now + chrono_duration(config.lease_ttl);
        let claimed = match repository
            .claim_background_lease(installation.id, owner_id, claim_now, lease_until)
            .await
        {
            Ok(claimed) => claimed,
            Err(error) => {
                tracing::warn!(
                    target: LOG_TARGET,
                    installation_id = %installation.id,
                    plugin = installation.name,
                    error = &error as &dyn std::error::Error,
                    "Failed to claim plugin background lease"
                );
                continue;
            }
        };
        if !claimed {
            continue;
        }

        let current_failures = retries
            .get(&installation.id)
            .map_or(0, |state| state.consecutive_failures);
        let run_id = Uuid::now_v7();
        let (stop_tx, stop_rx) = watch::channel(false);
        let stop_status = Arc::new(Mutex::new(None));
        let handle = tokio::spawn(run_background_task(BackgroundTaskContext {
            run_id,
            installation_id: installation.id,
            plugin_name: installation.name.clone(),
            revision: installation.revision,
            owner_id,
            current_failures,
            loaded,
            plugins: Arc::clone(plugins),
            dispatcher: Arc::clone(dispatcher),
            config,
            stop_rx,
            stop_status: Arc::clone(&stop_status),
            finished_tx: finished_tx.clone(),
        }));
        active.insert(
            installation.id,
            ActiveTask {
                run_id,
                revision: installation.revision,
                stop_tx,
                stop_status,
                handle,
            },
        );
    }
}

struct BackgroundTaskContext {
    run_id: Uuid,
    installation_id: Uuid,
    plugin_name: String,
    revision: i64,
    owner_id: Uuid,
    current_failures: u32,
    loaded: Arc<Loaded>,
    plugins: Arc<Plugins>,
    dispatcher: Arc<dyn TriggerDispatcher>,
    config: SupervisorConfig,
    stop_rx: watch::Receiver<bool>,
    stop_status: Arc<Mutex<Option<BackgroundStatus>>>,
    finished_tx: mpsc::UnboundedSender<TaskFinished>,
}

async fn run_background_task(ctx: BackgroundTaskContext) {
    let repository = ctx.plugins.repository().clone();
    let transport = ctx.plugins.transport().clone();
    let started = Instant::now();

    append_host_log(
        &repository,
        ctx.installation_id,
        &ctx.plugin_name,
        LogLevel::Info,
        format!("Started background activity (revision {}).", ctx.revision),
    )
    .await;

    let (runner_stop_tx, runner_stop_rx) = watch::channel(*ctx.stop_rx.borrow());
    let lost_lease = Arc::new(std::sync::atomic::AtomicBool::new(false));

    // Forward external supervisor stop signals into the runner's stop watch.
    let mut external_stop = ctx.stop_rx.clone();
    let forward_tx = runner_stop_tx.clone();
    let forward_stop = tokio::spawn(async move {
        if *external_stop.borrow() {
            let _ = forward_tx.send(true);
            return;
        }
        while external_stop.changed().await.is_ok() {
            if *external_stop.borrow() {
                let _ = forward_tx.send(true);
                return;
            }
        }
        let _ = forward_tx.send(true);
    });

    // Periodically renew the cluster lease and reset failure counts after sustained health.
    let hb_repo = repository.clone();
    let hb_stop_tx = runner_stop_tx.clone();
    let hb_lost = Arc::clone(&lost_lease);
    let hb_installation = ctx.installation_id;
    let hb_owner = ctx.owner_id;
    let hb_name = ctx.plugin_name.clone();
    let hb_config = ctx.config;
    let mut hb_stop_rx = runner_stop_rx.clone();
    let heartbeat = tokio::spawn(async move {
        let mut interval = tokio::time::interval(hb_config.heartbeat_interval);
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        // Consume the immediate first tick; lease was just claimed.
        interval.tick().await;
        let mut marked_healthy = false;
        loop {
            tokio::select! {
                biased;
                changed = hb_stop_rx.changed() => {
                    if changed.is_err() || *hb_stop_rx.borrow() {
                        return;
                    }
                }
                _ = interval.tick() => {
                    let now = Utc::now();
                    let lease_until = now + chrono_duration(hb_config.lease_ttl);
                    match hb_repo
                        .renew_background_lease(hb_installation, hb_owner, now, lease_until)
                        .await
                    {
                        Ok(true) => {
                            if !marked_healthy && started.elapsed() >= hb_config.healthy_reset_after {
                                marked_healthy = true;
                                if let Err(error) = hb_repo
                                    .mark_background_healthy(hb_installation, hb_owner, now)
                                    .await
                                {
                                    tracing::warn!(
                                        target: LOG_TARGET,
                                        installation_id = %hb_installation,
                                        plugin = hb_name,
                                        error = &error as &dyn std::error::Error,
                                        "Failed to clear background restart counter"
                                    );
                                }
                            }
                        }
                        Ok(false) => {
                            hb_lost.store(true, std::sync::atomic::Ordering::Relaxed);
                            let _ = hb_stop_tx.send(true);
                            return;
                        }
                        Err(error) => {
                            tracing::warn!(
                                target: LOG_TARGET,
                                installation_id = %hb_installation,
                                plugin = hb_name,
                                error = &error as &dyn std::error::Error,
                                "Failed to renew plugin background lease"
                            );
                        }
                    }
                }
            }
        }
    });

    let host = Arc::new(ServerBackgroundHost {
        installation_id: ctx.installation_id,
        plugin_name: ctx.plugin_name.clone(),
        repository: repository.clone(),
        dispatcher: ctx.dispatcher,
    });

    let exit = ctx
        .loaded
        .run_background(transport, host, runner_stop_rx, ctx.config.min_sleep)
        .await;

    let _ = runner_stop_tx.send(true);
    forward_stop.abort();
    heartbeat.abort();
    let _ = forward_stop.await;
    let _ = heartbeat.await;

    let runtime = started.elapsed();
    let was_lost_lease = lost_lease.load(std::sync::atomic::Ordering::Relaxed);
    let stop_requested = *ctx.stop_rx.borrow();
    let now = Utc::now();

    let outcome = if was_lost_lease {
        append_host_log(
            &repository,
            ctx.installation_id,
            &ctx.plugin_name,
            LogLevel::Warn,
            "Background activity stopped after losing its cluster lease.".to_owned(),
        )
        .await;
        TaskOutcome::LostLease
    } else if stop_requested || matches!(exit, BackgroundExit::Stopped) {
        let status = ctx
            .stop_status
            .lock()
            .ok()
            .and_then(|guard| *guard)
            .unwrap_or(BackgroundStatus::Stopped);
        let _ = repository
            .release_background_lease(ctx.installation_id, ctx.owner_id, status, None, None, now)
            .await;
        append_host_log(
            &repository,
            ctx.installation_id,
            &ctx.plugin_name,
            LogLevel::Info,
            "Background activity stopped.".to_owned(),
        )
        .await;
        TaskOutcome::Stopped
    } else {
        match exit {
            BackgroundExit::Stopped => TaskOutcome::Stopped,
            BackgroundExit::Completed => {
                let _ = repository
                    .release_background_lease(
                        ctx.installation_id,
                        ctx.owner_id,
                        BackgroundStatus::Stopped,
                        None,
                        None,
                        now,
                    )
                    .await;
                append_host_log(
                    &repository,
                    ctx.installation_id,
                    &ctx.plugin_name,
                    LogLevel::Info,
                    "Background activity exited cleanly.".to_owned(),
                )
                .await;
                TaskOutcome::Completed
            }
            BackgroundExit::Failed(message) => {
                let next_failures = if runtime >= ctx.config.healthy_reset_after {
                    1
                } else {
                    ctx.current_failures.saturating_add(1)
                };
                let tripped = next_failures >= ctx.config.max_consecutive_failures;
                let status = if tripped {
                    BackgroundStatus::Failed
                } else {
                    BackgroundStatus::Restarting
                };
                let _ = repository
                    .release_background_lease(
                        ctx.installation_id,
                        ctx.owner_id,
                        status,
                        Some(next_failures),
                        Some(&message),
                        now,
                    )
                    .await;
                append_host_log(
                    &repository,
                    ctx.installation_id,
                    &ctx.plugin_name,
                    LogLevel::Error,
                    format!("Background activity failed: {message}"),
                )
                .await;
                if tripped {
                    append_host_log(
                        &repository,
                        ctx.installation_id,
                        &ctx.plugin_name,
                        LogLevel::Error,
                        format!(
                            "Background activity stopped after {next_failures} consecutive \
                             failures. Update settings or click Restart to resume."
                        ),
                    )
                    .await;
                }
                TaskOutcome::Failed {
                    next_failures,
                    tripped,
                }
            }
        }
    };

    let _ = ctx.finished_tx.send(TaskFinished {
        installation_id: ctx.installation_id,
        revision: ctx.revision,
        run_id: ctx.run_id,
        outcome,
    });
}

struct ServerBackgroundHost {
    installation_id: Uuid,
    plugin_name: String,
    repository: Arc<dyn PluginRepository>,
    dispatcher: Arc<dyn TriggerDispatcher>,
}

#[async_trait::async_trait]
impl BackgroundHost for ServerBackgroundHost {
    async fn storage_get(&self, key: &str) -> Option<Vec<u8>> {
        match self.repository.storage_get(self.installation_id, key).await {
            Ok(value) => value,
            Err(error) => {
                tracing::error!(
                    target: LOG_TARGET,
                    installation_id = %self.installation_id,
                    plugin = self.plugin_name,
                    error = &error as &dyn std::error::Error,
                    "Failed to read plugin background storage"
                );
                None
            }
        }
    }

    async fn storage_set(&self, key: String, value: Vec<u8>, quota: u64) -> Result<(), (u64, u64)> {
        let mut change = StorageChange::default();
        change.set.insert(key, value);
        match self
            .repository
            .commit_storage(self.installation_id, &change, quota)
            .await
        {
            Ok(()) => Ok(()),
            Err(RepositoryError::PluginStorageFull) => {
                let used = self
                    .repository
                    .storage_used(self.installation_id)
                    .await
                    .unwrap_or(quota);
                Err((used, quota))
            }
            Err(error) => {
                tracing::error!(
                    target: LOG_TARGET,
                    installation_id = %self.installation_id,
                    plugin = self.plugin_name,
                    error = &error as &dyn std::error::Error,
                    "Failed to write plugin background storage"
                );
                Err((quota, quota))
            }
        }
    }

    async fn storage_remove(&self, key: &str) {
        let change = StorageChange {
            set: std::collections::BTreeMap::new(),
            removed: vec![key.to_owned()],
        };
        if let Err(error) = self
            .repository
            .commit_storage(self.installation_id, &change, u64::MAX)
            .await
        {
            tracing::error!(
                target: LOG_TARGET,
                installation_id = %self.installation_id,
                plugin = self.plugin_name,
                error = &error as &dyn std::error::Error,
                "Failed to remove key from plugin background storage"
            );
        }
    }

    async fn storage_keys(&self) -> Vec<String> {
        match self.repository.storage_keys(self.installation_id).await {
            Ok(keys) => keys,
            Err(error) => {
                tracing::error!(
                    target: LOG_TARGET,
                    installation_id = %self.installation_id,
                    plugin = self.plugin_name,
                    error = &error as &dyn std::error::Error,
                    "Failed to list plugin background storage keys"
                );
                Vec::new()
            }
        }
    }

    async fn log_line(&self, line: LogLine) {
        let new_line = NewLogLine {
            level: line.level,
            source: line.source,
            message: line.message,
            call_id: None,
            automation_id: None,
            document_id: None,
        };
        trace_line(self.installation_id, &self.plugin_name, &new_line);
        if let Err(error) = self
            .repository
            .append_logs(self.installation_id, &[new_line])
            .await
        {
            tracing::error!(
                target: LOG_TARGET,
                installation_id = %self.installation_id,
                plugin = self.plugin_name,
                error = &error as &dyn std::error::Error,
                "Failed to persist plugin background log line"
            );
        }
    }

    async fn emit_trigger(&self, event: EmittedTrigger) {
        if let Err(error) = self
            .repository
            .record_background_event(self.installation_id, Utc::now())
            .await
        {
            tracing::warn!(
                target: LOG_TARGET,
                installation_id = %self.installation_id,
                plugin = self.plugin_name,
                trigger = event.trigger,
                error = &error as &dyn std::error::Error,
                "Failed to record emitted plugin trigger telemetry"
            );
        }
        self.dispatcher.dispatch(self.installation_id, event).await;
    }

    async fn subscriptions(&self) -> Vec<TriggerSubscription> {
        self.dispatcher.subscriptions(self.installation_id).await
    }
}

async fn append_host_log(
    repository: &Arc<dyn PluginRepository>,
    installation_id: Uuid,
    plugin_name: &str,
    level: LogLevel,
    message: String,
) {
    let line = NewLogLine {
        level,
        source: LogSource::Host,
        message,
        call_id: None,
        automation_id: None,
        document_id: None,
    };
    trace_line(installation_id, plugin_name, &line);
    if let Err(error) = repository.append_logs(installation_id, &[line]).await {
        tracing::error!(
            target: LOG_TARGET,
            installation_id = %installation_id,
            plugin = plugin_name,
            error = &error as &dyn std::error::Error,
            "Failed to write a plugin background host log line"
        );
    }
}

fn chrono_duration(duration: Duration) -> ChronoDuration {
    ChronoDuration::from_std(duration).unwrap_or_else(|_| ChronoDuration::seconds(30))
}
