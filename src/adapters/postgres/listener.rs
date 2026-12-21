use std::{sync::Arc, time::Duration};

use sqlx::{
    Row,
    postgres::{PgConnectOptions, PgListener, PgPoolOptions},
};
use tokio::sync::{Notify, watch};

use super::{
    access::AccessCache,
    users::{DirectoryCache, SessionCache},
};

const ACCESS_GENERATION_CHANNEL: &str = "access_generation";
const SESSION_INVALIDATION_CHANNEL: &str = "session_invalidation";
const DIRECTORY_CHANGED_CHANNEL: &str = "directory_changed";
const INITIAL_RETRY_BACKOFF: Duration = Duration::from_millis(100);
const MAX_RETRY_BACKOFF: Duration = Duration::from_secs(5);

pub(super) struct AccessListener {
    stop_tx: watch::Sender<bool>,
    wake: Arc<Notify>,
}

impl AccessListener {
    pub(super) fn spawn(
        options: PgConnectOptions,
        access_cache: Arc<AccessCache>,
        session_cache: Arc<SessionCache>,
        directory_cache: Arc<DirectoryCache>,
    ) -> Self {
        let (stop_tx, stop_rx) = watch::channel(false);
        let wake = Arc::new(Notify::new());
        let task_wake = Arc::clone(&wake);
        tokio::spawn(async move {
            run_listener(
                options,
                access_cache,
                session_cache,
                directory_cache,
                stop_rx,
                task_wake,
            )
            .await;
        });
        Self { stop_tx, wake }
    }

    pub(super) fn wake(&self) {
        self.wake.notify_one();
    }
}

impl Drop for AccessListener {
    fn drop(&mut self) {
        let _ = self.stop_tx.send(true);
        self.wake.notify_one();
    }
}

fn parse_schema_generation(payload: &str, expected_schema: &str) -> Option<i64> {
    match payload.split_once(':') {
        Some((schema, value)) => (schema == expected_schema)
            .then(|| value.parse::<i64>().ok())
            .flatten(),
        None => (expected_schema == "public")
            .then(|| payload.parse::<i64>().ok())
            .flatten(),
    }
}

fn matches_schema_marker(payload: &str, expected_schema: &str) -> bool {
    match payload.split_once(':') {
        Some((schema, _)) => schema == expected_schema,
        None => expected_schema == "public",
    }
}

async fn sync_listener_state(
    listener: &mut PgListener,
    access_cache: &AccessCache,
    session_cache: &SessionCache,
    directory_cache: &DirectoryCache,
) -> Result<String, sqlx::Error> {
    let observed_seq = access_cache.begin_generation_sync();
    let row = sqlx::query(
        "SELECT current_schema() AS schema_name, \
                (SELECT generation FROM access_generation WHERE id = TRUE) AS generation",
    )
    .fetch_one(&mut *listener)
    .await?;
    let schema: String = row.try_get("schema_name")?;
    let generation: i64 = row.try_get("generation")?;
    session_cache.invalidate_all();
    directory_cache.invalidate_all();
    access_cache.finish_generation_sync(observed_seq, generation);
    access_cache.set_listener_connected(true);
    Ok(schema)
}

async fn wait_retry(stop_rx: &mut watch::Receiver<bool>, wake: &Notify, delay: Duration) -> bool {
    let sleep = tokio::time::sleep(delay);
    tokio::pin!(sleep);
    tokio::select! {
        biased;
        changed = stop_rx.changed() => !(changed.is_err() || *stop_rx.borrow()),
        () = wake.notified() => !*stop_rx.borrow(),
        () = &mut sleep => !*stop_rx.borrow(),
    }
}

async fn run_listener(
    options: PgConnectOptions,
    access_cache: Arc<AccessCache>,
    session_cache: Arc<SessionCache>,
    directory_cache: Arc<DirectoryCache>,
    mut stop_rx: watch::Receiver<bool>,
    wake: Arc<Notify>,
) {
    let listener_pool = PgPoolOptions::new()
        .min_connections(0)
        .max_connections(1)
        .acquire_timeout(Duration::from_secs(5))
        .max_lifetime(None)
        .idle_timeout(None)
        .connect_lazy_with(options);
    let mut backoff = INITIAL_RETRY_BACKOFF;

    while !*stop_rx.borrow() {
        let mut listener = match tokio::select! {
            biased;
            changed = stop_rx.changed() => {
                if changed.is_err() || *stop_rx.borrow() {
                    break;
                }
                continue;
            }
            result = PgListener::connect_with(&listener_pool) => result,
        } {
            Ok(listener) => listener,
            Err(error) => {
                access_cache.set_listener_connected(false);
                session_cache.invalidate_all();
                directory_cache.invalidate_all();
                tracing::debug!(%error, "PostgreSQL access listener connection failed; falling back to SQL polling");
                if !wait_retry(&mut stop_rx, &wake, backoff).await {
                    break;
                }
                backoff = (backoff * 2).min(MAX_RETRY_BACKOFF);
                continue;
            }
        };

        listener.eager_reconnect(false);
        if let Err(error) = listener
            .listen_all([
                ACCESS_GENERATION_CHANNEL,
                SESSION_INVALIDATION_CHANNEL,
                DIRECTORY_CHANGED_CHANNEL,
            ])
            .await
        {
            access_cache.set_listener_connected(false);
            session_cache.invalidate_all();
            directory_cache.invalidate_all();
            tracing::debug!(%error, "PostgreSQL LISTEN setup failed; retrying");
            drop(listener);
            if !wait_retry(&mut stop_rx, &wake, backoff).await {
                break;
            }
            backoff = (backoff * 2).min(MAX_RETRY_BACKOFF);
            continue;
        }

        let mut schema = match sync_listener_state(
            &mut listener,
            &access_cache,
            &session_cache,
            &directory_cache,
        )
        .await
        {
            Ok(schema) => {
                backoff = INITIAL_RETRY_BACKOFF;
                schema
            }
            Err(error) => {
                access_cache.set_listener_connected(false);
                session_cache.invalidate_all();
                directory_cache.invalidate_all();
                tracing::debug!(%error, "PostgreSQL access listener bootstrap sync failed; retrying");
                drop(listener);
                if !wait_retry(&mut stop_rx, &wake, backoff).await {
                    break;
                }
                backoff = (backoff * 2).min(MAX_RETRY_BACKOFF);
                continue;
            }
        };

        loop {
            let received = tokio::select! {
                biased;
                changed = stop_rx.changed() => {
                    if changed.is_err() || *stop_rx.borrow() {
                        drop(listener);
                        access_cache.set_listener_connected(false);
                        listener_pool.close().await;
                        return;
                    }
                    continue;
                }
                result = listener.try_recv() => result,
            };
            match received {
                Ok(Some(notification)) => match notification.channel() {
                    ACCESS_GENERATION_CHANNEL => {
                        if let Some(generation) =
                            parse_schema_generation(notification.payload(), &schema)
                            && access_cache.observe_generation(generation)
                        {
                            session_cache.invalidate_all();
                            directory_cache.invalidate_all();
                        }
                    }
                    SESSION_INVALIDATION_CHANNEL
                        if matches_schema_marker(notification.payload(), &schema) =>
                    {
                        session_cache.invalidate_all();
                    }
                    DIRECTORY_CHANGED_CHANNEL
                        if matches_schema_marker(notification.payload(), &schema) =>
                    {
                        directory_cache.invalidate_all();
                    }
                    _ => {}
                },
                Ok(None) => {
                    access_cache.set_listener_connected(false);
                    session_cache.invalidate_all();
                    directory_cache.invalidate_all();
                    let resynced = tokio::select! {
                        biased;
                        changed = stop_rx.changed() => {
                            if changed.is_err() || *stop_rx.borrow() {
                                drop(listener);
                                access_cache.set_listener_connected(false);
                                listener_pool.close().await;
                                return;
                            }
                            sync_listener_state(&mut listener, &access_cache, &session_cache, &directory_cache).await
                        }
                        result = sync_listener_state(&mut listener, &access_cache, &session_cache, &directory_cache) => result,
                    };
                    match resynced {
                        Ok(refreshed_schema) => {
                            schema = refreshed_schema;
                        }
                        Err(error) => {
                            access_cache.set_listener_connected(false);
                            session_cache.invalidate_all();
                            directory_cache.invalidate_all();
                            tracing::debug!(%error, "PostgreSQL access listener resync failed after reconnect");
                            break;
                        }
                    }
                }
                Err(error) => {
                    access_cache.set_listener_connected(false);
                    session_cache.invalidate_all();
                    directory_cache.invalidate_all();
                    tracing::debug!(%error, "PostgreSQL access listener disconnected; retrying");
                    break;
                }
            }
        }
        drop(listener);
        if !wait_retry(&mut stop_rx, &wake, backoff).await {
            break;
        }
        backoff = (backoff * 2).min(MAX_RETRY_BACKOFF);
    }

    access_cache.set_listener_connected(false);
    listener_pool.close().await;
}

#[cfg(test)]
mod tests {
    use super::{matches_schema_marker, parse_schema_generation};

    #[test]
    fn schema_scoped_generation_payloads_prevent_cross_schema_bleed() {
        assert_eq!(parse_schema_generation("42", "public"), Some(42));
        assert_eq!(parse_schema_generation("42", "test_schema_a"), None);
        assert_eq!(
            parse_schema_generation("test_schema_a:42", "test_schema_a"),
            Some(42)
        );
        assert_eq!(
            parse_schema_generation("test_schema_a:42", "test_schema_b"),
            None
        );
        assert_eq!(parse_schema_generation("public:7", "public"), Some(7));
        assert_eq!(parse_schema_generation("bad", "public"), None);
    }

    #[test]
    fn schema_scoped_session_markers_isolate_schemas() {
        assert!(matches_schema_marker("all", "public"));
        assert!(!matches_schema_marker("all", "test_schema_a"));
        assert!(matches_schema_marker("test_schema_a:all", "test_schema_a"));
        assert!(!matches_schema_marker("test_schema_a:all", "test_schema_b"));
    }
}
