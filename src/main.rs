use planrs::{
    adapters::{
        document_cache,
        filesystem_blobs::FilesystemBlobStore,
        http_link_preview::HttpLinkPreviewFetcher,
        postgres::{PoolConfig, PostgresRepository},
    },
    controller::{
        blobs::{BlobMaintenance, maintain_blobs},
        router::{self, Dependencies},
    },
    ports::{
        link_preview::LinkPreviewFetcher,
        plugins::{KEPT_LOG_LINES, PluginRepository},
        repository::{
            AccessRepository, DocumentBatchWriter, DocumentRepository, InvitationRepository,
            OnboardingRepository, SessionRepository, UserRepository,
        },
        themes::ThemeRepository,
    },
    services::{
        oidc::{OidcConfig, OidcProvider},
        onboarding::Onboarding,
        plugins::Plugins,
        themes::Themes,
    },
};
use std::{
    env,
    ffi::OsStr,
    path::PathBuf,
    sync::Arc,
    time::{Duration, SystemTime},
};

use chrono::{Duration as ChronoDuration, Utc};
use planrs_plugins::{GuardedTransport, SecretKey};
use tracing::{Instrument, error, info};

const TRASH_RETENTION_DAYS: i64 = 30;
const UPDATE_RETENTION_DAYS: i64 = 30;
/// How long a plugin's log lines are kept (`FR-PLUGIN-062`).
const PLUGIN_LOG_RETENTION_DAYS: i64 = 7;
const KEPT_UPDATES_PER_DOCUMENT: i64 = 100;
/// The longest flush interval: a longer one would leave snapshots and
/// modification times behind for no gain, and overflow the timer.
const MAX_FLUSH_INTERVAL_SECS: u64 = 86_400;
/// How often the server looks for scheduled automations that are due, by
/// default (`NFR-AUTO-001`).
const DEFAULT_AUTOMATION_TICK_SECS: u64 = 15;
/// The longest automation tick: a day, like the flush interval, which keeps
/// the timer from overflowing.
const MAX_AUTOMATION_TICK_SECS: u64 = 86_400;
/// How long shutdown waits for the cached documents to be written back.
/// Cutting it short loses nothing: every update is in the log.
const SHUTDOWN_FLUSH_LIMIT: Duration = Duration::from_secs(30);

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let _telemetry = planrs::telemetry::init()?;

    info!("Starting application");

    // Read before the database: an unusable single sign-on setting stops
    // startup at once (FR-OIDC-002). The provider itself is contacted only
    // when someone signs in (FR-OIDC-003).
    let oidc = match OidcConfig::from_env()? {
        Some(config) => {
            info!(
                issuer = %config.issuer,
                allow_new_users = config.allow_new_users,
                group_sync = config.group_sync,
                auto_redirect = config.auto_redirect,
                "Single sign-on is enabled"
            );
            Some(Arc::new(OidcProvider::new(config)?))
        }
        None => None,
    };

    // An unknown setting stops startup rather than guessing (FR-UNFURL-040).
    let link_previews: Option<Arc<dyn LinkPreviewFetcher>> =
        if link_previews_enabled(env::var("PLANRS_LINK_PREVIEWS").ok().as_deref())? {
            info!("Link previews are enabled");
            Some(Arc::new(HttpLinkPreviewFetcher::new()?))
        } else {
            info!("Link previews are disabled");
            None
        };

    // Plugins are off unless turned on; an unknown setting or a secret key
    // that cannot be used stops startup (FR-PLUGIN-001, FR-PLUGIN-003,
    // FR-PLUGIN-032).
    let plugins_on = plugins_enabled(env::var("PLANRS_PLUGINS").ok().as_deref())?;
    let plugin_file_indexes =
        plugin_file_indexes_enabled(env::var("PLANRS_PLUGIN_FILE_INDEXES").ok().as_deref())?;
    let theme_file_indexes =
        theme_file_indexes_enabled(env::var("PLANRS_THEME_FILE_INDEXES").ok().as_deref())?;
    let secret_key = secret_key(env::var("PLANRS_SECRET_KEY").ok().as_deref())?;

    // A server that could not keep uploads does not start (FR-BLOB-040).
    let blob_store = Arc::new(FilesystemBlobStore::new(blob_dir(
        env::var_os("PLANRS_BLOB_DIR").as_deref(),
    )));
    if let Err(error) = blob_store.prepare().await {
        error!(
            error = &error as &dyn std::error::Error,
            path = %blob_store.root().display(),
            "The blob directory cannot be created or written; aborting startup"
        );
        return Err(format!(
            "PLANRS_BLOB_DIR {} is not a writable directory: {error}",
            blob_store.root().display()
        )
        .into());
    }
    info!(path = %blob_store.root().display(), "Storing uploaded files");

    let database_url = env::var("DATABASE_URL")?;
    let pool_config = PoolConfig {
        max_connections: max_connections(env::var("PLANRS_DB_MAX_CONNECTIONS").ok().as_deref())?,
        ..PoolConfig::default()
    };
    // Invalid cache settings stop startup like any other (FR-API-006).
    let cache_capacity = positive_setting(
        "PLANRS_DOCUMENT_CACHE_CAPACITY",
        env::var("PLANRS_DOCUMENT_CACHE_CAPACITY").ok().as_deref(),
        document_cache::DEFAULT_CAPACITY,
        usize::MAX,
    )?;
    let flush_interval = Duration::from_secs(positive_setting(
        "PLANRS_DOCUMENT_FLUSH_INTERVAL_SECS",
        env::var("PLANRS_DOCUMENT_FLUSH_INTERVAL_SECS")
            .ok()
            .as_deref(),
        document_cache::DEFAULT_FLUSH_INTERVAL.as_secs(),
        MAX_FLUSH_INTERVAL_SECS,
    )?);
    let idle_after = Duration::from_secs(positive_setting(
        "PLANRS_DOCUMENT_IDLE_SECS",
        env::var("PLANRS_DOCUMENT_IDLE_SECS").ok().as_deref(),
        document_cache::DEFAULT_IDLE_AFTER.as_secs(),
        u64::MAX,
    )?);
    // NFR-AUTO-001: an invalid tick stops startup like any other setting.
    let automation_tick = Duration::from_secs(automation_tick_secs(
        env::var("PLANRS_AUTOMATION_TICK_SECS").ok().as_deref(),
    )?);
    let postgres = Arc::new(
        PostgresRepository::connect_with(&database_url, pool_config)
            .await?
            .with_document_cache_capacity(cache_capacity),
    );
    postgres.migrate().await?;
    info!(
        capacity = cache_capacity,
        flush_interval_secs = flush_interval.as_secs(),
        idle_secs = idle_after.as_secs(),
        "Caching hot documents"
    );
    // NFR-RELIABILITY-010, NFR-RELIABILITY-014
    postgres.spawn_document_write_back(flush_interval, idle_after);
    let cached_documents = postgres.clone();
    let pool_demand = postgres.pool_demand();
    let user_repository: Arc<dyn UserRepository> = postgres.clone();
    let document_repository: Arc<dyn DocumentRepository> = postgres.clone();
    let session_repository: Arc<dyn SessionRepository> = postgres.clone();
    let access_repository: Arc<dyn AccessRepository> = postgres.clone();
    let invitation_repository: Arc<dyn InvitationRepository> = postgres.clone();
    let document_batch_writer: Arc<dyn DocumentBatchWriter> = postgres.clone();
    let plugin_repository: Arc<dyn PluginRepository> = postgres.clone();
    let theme_repository: Arc<dyn ThemeRepository> = postgres.clone();
    let onboarding_repository: Arc<dyn OnboardingRepository> = postgres;

    let maintenance_repository = document_repository.clone();
    let maintenance_sessions = session_repository.clone();
    let maintenance_blobs = blob_store.clone();
    let maintenance_plugins = plugins_on.then(|| plugin_repository.clone());
    let maintenance_themes = theme_repository.clone();
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_hours(1));
        loop {
            interval.tick().await;
            let tick = tracing::info_span!("maintenance.tick");
            async {
                let before = Utc::now() - ChronoDuration::days(TRASH_RETENTION_DAYS);
                match maintenance_repository.purge_trashed_before(before).await {
                    Ok(0) => {}
                    Ok(count) => info!(count, "Purged documents from the trash"),
                    Err(error) => error!(
                        error = &error as &dyn std::error::Error,
                        "Failed to purge documents from the trash"
                    ),
                }
                // After the purge, so the bytes of what it removed go now.
                match maintain_blobs(
                    maintenance_repository.as_ref(),
                    maintenance_blobs.as_ref(),
                    SystemTime::now(),
                )
                .await
                {
                    Ok(BlobMaintenance {
                        documents: 0,
                        files: 0,
                    }) => {}
                    Ok(BlobMaintenance { documents, files }) => info!(
                        documents,
                        files, "Deleted blob documents and files nothing uses"
                    ),
                    Err(error) => error!(
                        error = &error as &dyn std::error::Error,
                        "Failed to maintain blobs"
                    ),
                }
                let compact_before = Utc::now() - ChronoDuration::days(UPDATE_RETENTION_DAYS);
                match maintenance_repository
                    .compact_document_updates(compact_before, KEPT_UPDATES_PER_DOCUMENT)
                    .await
                {
                    Ok(0) => {}
                    Ok(count) => info!(count, "Compacted historical CRDT updates"),
                    Err(error) => error!(
                        error = &error as &dyn std::error::Error,
                        "Failed to compact CRDT updates"
                    ),
                }
                match maintenance_sessions.purge_expired_sessions().await {
                    Ok(0) => {}
                    Ok(count) => info!(count, "Purged expired sessions"),
                    Err(error) => error!(
                        error = &error as &dyn std::error::Error,
                        "Failed to purge expired sessions"
                    ),
                }
                if let Some(plugins) = &maintenance_plugins {
                    // FR-PLUGIN-062
                    let before = Utc::now() - ChronoDuration::days(PLUGIN_LOG_RETENTION_DAYS);
                    match plugins.trim_logs(before, KEPT_LOG_LINES).await {
                        Ok(0) => {}
                        Ok(count) => info!(count, "Trimmed plugin logs"),
                        Err(error) => error!(
                            error = &error as &dyn std::error::Error,
                            "Failed to trim plugin logs"
                        ),
                    }
                    match plugins.delete_unreferenced_artifacts().await {
                        Ok(0) => {}
                        Ok(count) => info!(count, "Deleted plugin files no installation uses"),
                        Err(error) => error!(
                            error = &error as &dyn std::error::Error,
                            "Failed to delete unused plugin files"
                        ),
                    }
                }
                match maintenance_themes.delete_unreferenced_artifacts().await {
                    Ok(0) => {}
                    Ok(count) => info!(count, "Deleted theme files no installation uses"),
                    Err(error) => error!(
                        error = &error as &dyn std::error::Error,
                        "Failed to delete unused theme files"
                    ),
                }
            }
            .instrument(tick)
            .await;
        }
    });

    let onboarding = Onboarding::builder()
        .user_repository(user_repository.clone())
        .onboarding_repository(onboarding_repository.clone())
        .build();

    // A store that cannot answer this cannot serve requests either.
    match onboarding.run().await {
        Ok(false) => {}
        Ok(true) => info!("Workspace setup is waiting for the first administrator"),
        Err(error) => {
            error!(
                error = &error as &dyn std::error::Error,
                "Onboarding failed; aborting startup"
            );
            return Err(error.into());
        }
    }

    // FR-PLUGIN-020: every enabled installation is loaded, and the catalog
    // set, before the scheduler runs any automation. A plugin that cannot
    // load is turned off; the server starts anyway (FR-PLUGIN-021).
    let plugins = if plugins_on {
        info!(
            file_indexes = plugin_file_indexes,
            secret_key = secret_key.is_some(),
            "Plugins are enabled"
        );
        let plugins = Arc::new(Plugins::new(
            plugin_repository,
            Arc::new(GuardedTransport::new()?),
            secret_key,
            plugin_file_indexes,
        )?);
        let loaded = plugins.load_all().await;
        info!(
            loaded = loaded.loaded,
            failed = loaded.failed,
            "Loaded plugins"
        );
        // A store that cannot be read now does not stop the server: the
        // catalog stays empty until the next tick reads it again.
        if let Err(error) = plugins.refresh_catalog().await {
            error!(
                error = &error as &dyn std::error::Error,
                "Failed to read the plugin catalog; the next tick reads it again"
            );
        }
        Some(plugins)
    } else {
        info!("Plugins are disabled");
        None
    };

    let themes = Arc::new(Themes::new(
        theme_repository,
        Arc::new(GuardedTransport::new()?),
        theme_file_indexes,
    ));
    info!(file_indexes = theme_file_indexes, "Themes are enabled");

    info!(
        tick_secs = automation_tick.as_secs(),
        "Running scheduled automations"
    );
    let (router, scheduler) = router::router_with_automations(
        Dependencies {
            user_repository,
            document_repository,
            session_repository,
            access_repository,
            onboarding_repository,
            invitation_repository,
            document_batch_writer,
            oidc,
            blob_store,
            link_previews,
            plugins,
            themes: Some(themes),
            pool_demand: Some(pool_demand),
        },
        automation_tick,
    );
    let address = env::var("PLANRS_ADDR").unwrap_or_else(|_| "0.0.0.0:3000".to_string());
    let listener = tokio::net::TcpListener::bind(&address).await?;
    info!("Listening on {}", listener.local_addr()?);

    let served = axum::serve(listener, router)
        .with_graceful_shutdown(shutdown_signal())
        .await;
    // NFR-AUTO-001: no automation tick starts from now on, and the one
    // running finishes first, so what it writes is written back below and
    // its runs are recorded rather than cut off by the exit.
    if tokio::time::timeout(SHUTDOWN_FLUSH_LIMIT, scheduler.stop())
        .await
        .is_err()
    {
        error!(
            limit_secs = SHUTDOWN_FLUSH_LIMIT.as_secs(),
            "A scheduled automation tick took too long to finish; shutting down anyway"
        );
    }
    // NFR-RELIABILITY-011: also when serving failed. Every update is in the
    // log already; this stores the snapshots, so the next start replays
    // nothing.
    match tokio::time::timeout(SHUTDOWN_FLUSH_LIMIT, cached_documents.flush_documents()).await {
        Ok(flushed) if flushed.failed > 0 => error!(
            written = flushed.written,
            failed = flushed.failed,
            "Some documents could not be written back on shutdown; the next start replays their log"
        ),
        Ok(flushed) => info!(written = flushed.written, "Wrote back cached documents"),
        Err(_) => error!(
            limit_secs = SHUTDOWN_FLUSH_LIMIT.as_secs(),
            "Writing back cached documents took too long; the next start replays their log"
        ),
    }
    served?;
    info!("Shutdown successful");
    Ok(())
}

/// A positive integer setting no larger than `max`, or `default` when the
/// variable is unset or blank. Any other value stops startup instead of
/// running with a guess.
fn positive_setting<T>(name: &str, value: Option<&str>, default: T, max: T) -> Result<T, String>
where
    T: std::str::FromStr + PartialOrd + Default + std::fmt::Display + Copy,
{
    match value.map(str::trim).filter(|value| !value.is_empty()) {
        None => Ok(default),
        Some(value) => match value.parse::<T>() {
            Ok(parsed) if parsed > max => {
                Err(format!("{name} must be at most {max}, got {value:?}"))
            }
            Ok(parsed) if parsed > T::default() => Ok(parsed),
            _ => Err(format!("{name} must be a positive integer, got {value:?}")),
        },
    }
}

/// How often the server looks for due scheduled automations, in seconds,
/// from `PLANRS_AUTOMATION_TICK_SECS` (`NFR-AUTO-001`).
fn automation_tick_secs(value: Option<&str>) -> Result<u64, String> {
    positive_setting(
        "PLANRS_AUTOMATION_TICK_SECS",
        value,
        DEFAULT_AUTOMATION_TICK_SECS,
        MAX_AUTOMATION_TICK_SECS,
    )
}

/// The pool size from `PLANRS_DB_MAX_CONNECTIONS`, or the default when the
/// variable is unset or blank. A value that is not a positive number stops
/// startup instead of silently running with another size.
fn max_connections(value: Option<&str>) -> Result<u32, String> {
    positive_setting(
        "PLANRS_DB_MAX_CONNECTIONS",
        value,
        PoolConfig::DEFAULT_MAX_CONNECTIONS,
        u32::MAX,
    )
}

/// The blob store directory from `PLANRS_BLOB_DIR`, or `data/blobs` under
/// the working directory when the variable is unset or empty (FR-BLOB-040).
fn blob_dir(value: Option<&OsStr>) -> PathBuf {
    value
        .filter(|value| !value.is_empty())
        .map_or_else(|| PathBuf::from("data/blobs"), PathBuf::from)
}

/// Whether `PLANRS_LINK_PREVIEWS` turns link previews on: `on`, the default
/// when the variable is unset or blank, or `off`. Any other value stops
/// startup (FR-UNFURL-040, FR-API-006).
fn link_previews_enabled(value: Option<&str>) -> Result<bool, String> {
    switch_setting("PLANRS_LINK_PREVIEWS", value, true)
}

/// An `on` or `off` setting, `default` when unset or blank; any other value
/// stops startup.
fn switch_setting(name: &str, value: Option<&str>, default: bool) -> Result<bool, String> {
    match value.map(str::trim).filter(|value| !value.is_empty()) {
        None => Ok(default),
        Some("on") => Ok(true),
        Some("off") => Ok(false),
        Some(value) => Err(format!("{name} must be on or off, got {value:?}")),
    }
}

/// Whether `PLANRS_PLUGINS` turns plugins on: `off` by default
/// (FR-PLUGIN-001).
fn plugins_enabled(value: Option<&str>) -> Result<bool, String> {
    switch_setting("PLANRS_PLUGINS", value, false)
}

/// Whether `PLANRS_PLUGIN_FILE_INDEXES` allows `file:` indexes: `off` by
/// default (FR-PLUGIN-003).
fn plugin_file_indexes_enabled(value: Option<&str>) -> Result<bool, String> {
    switch_setting("PLANRS_PLUGIN_FILE_INDEXES", value, false)
}

/// Whether `PLANRS_THEME_FILE_INDEXES` allows `file:` theme indexes: `off` by
/// default (FR-THEME-010).
fn theme_file_indexes_enabled(value: Option<&str>) -> Result<bool, String> {
    switch_setting("PLANRS_THEME_FILE_INDEXES", value, false)
}

/// The key secret settings are encrypted with, from `PLANRS_SECRET_KEY`
/// (64 hexadecimal digits, as the installer writes, or the base64 of 32
/// bytes); none when unset or blank. A key that cannot be used stops
/// startup, without repeating it (FR-PLUGIN-032, FR-INSTALL-028).
fn secret_key(value: Option<&str>) -> Result<Option<SecretKey>, String> {
    match value.map(str::trim).filter(|value| !value.is_empty()) {
        None => Ok(None),
        Some(value) => SecretKey::parse(value).map(Some).map_err(|_| {
            "PLANRS_SECRET_KEY must be 32 bytes as 64 hexadecimal digits or base64".to_owned()
        }),
    }
}

/// Waits for Ctrl+C or, in containers, the SIGTERM sent by `docker stop`.
async fn shutdown_signal() {
    // A signal that cannot be listened for never arrives: the server keeps
    // running and the other signal still stops it.
    let ctrl_c = async {
        if let Err(error) = tokio::signal::ctrl_c().await {
            error!(%error, "Failed to listen for Ctrl+C");
            std::future::pending::<()>().await;
        }
    };

    #[cfg(unix)]
    let terminate = async {
        match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            Ok(mut signal) => {
                signal.recv().await;
            }
            Err(error) => {
                error!(%error, "Failed to listen for SIGTERM");
                std::future::pending::<()>().await;
            }
        }
    };

    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        () = ctrl_c => {}
        () = terminate => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pool_size_comes_from_the_environment_or_the_default() {
        assert_eq!(max_connections(None), Ok(10));
        assert_eq!(max_connections(Some("  ")), Ok(10));
        assert_eq!(max_connections(Some("25")), Ok(25));
        assert!(max_connections(Some("0")).is_err());
        assert!(max_connections(Some("-1")).is_err());
        assert!(max_connections(Some("many")).is_err());
    }

    // FR-API-005, FR-API-006
    #[test]
    fn document_cache_settings_come_from_the_environment_or_the_default() {
        let capacity = |value| {
            positive_setting(
                "PLANRS_DOCUMENT_CACHE_CAPACITY",
                value,
                256_usize,
                usize::MAX,
            )
        };
        assert_eq!(capacity(None), Ok(256));
        assert_eq!(capacity(Some(" ")), Ok(256));
        assert_eq!(capacity(Some("1000")), Ok(1000));
        let interval = |value| {
            positive_setting(
                "PLANRS_DOCUMENT_FLUSH_INTERVAL_SECS",
                value,
                5_u64,
                MAX_FLUSH_INTERVAL_SECS,
            )
        };
        assert_eq!(interval(None), Ok(5));
        assert_eq!(interval(Some(" 30 ")), Ok(30));
        assert_eq!(interval(Some("86400")), Ok(86_400));
        assert!(interval(Some("86401")).is_err(), "a day at most");
        assert!(interval(Some("18446744073709551615")).is_err());
        let idle = |value| positive_setting("PLANRS_DOCUMENT_IDLE_SECS", value, 300_u64, u64::MAX);
        assert_eq!(idle(None), Ok(300));
        assert_eq!(idle(Some("60")), Ok(60));
        assert!(idle(Some("0")).is_err());
        for invalid in ["0", "-1", "1.5", "5s", "many"] {
            let error = interval(Some(invalid)).unwrap_err();
            assert!(
                error.contains("PLANRS_DOCUMENT_FLUSH_INTERVAL_SECS"),
                "{error}"
            );
            assert!(capacity(Some(invalid)).is_err(), "{invalid}");
        }
    }

    // NFR-AUTO-001
    #[test]
    fn the_automation_tick_comes_from_the_environment_or_the_default() {
        assert_eq!(automation_tick_secs(None), Ok(15));
        assert_eq!(automation_tick_secs(Some("  ")), Ok(15));
        assert_eq!(automation_tick_secs(Some(" 60 ")), Ok(60));
        assert_eq!(automation_tick_secs(Some("86400")), Ok(86_400));
        for invalid in ["0", "-1", "1.5", "15s", "never", "86401"] {
            let error = automation_tick_secs(Some(invalid)).unwrap_err();
            assert!(error.contains("PLANRS_AUTOMATION_TICK_SECS"), "{error}");
        }
    }

    // FR-UNFURL-040
    #[test]
    fn link_previews_are_on_unless_turned_off() {
        assert_eq!(link_previews_enabled(None), Ok(true));
        assert_eq!(link_previews_enabled(Some("")), Ok(true));
        assert_eq!(link_previews_enabled(Some("  ")), Ok(true));
        assert_eq!(link_previews_enabled(Some("on")), Ok(true));
        assert_eq!(link_previews_enabled(Some(" off ")), Ok(false));
        for invalid in ["true", "false", "0", "1", "OFF", "disabled", "of"] {
            assert!(link_previews_enabled(Some(invalid)).is_err(), "{invalid}");
        }
    }

    // FR-PLUGIN-001, FR-PLUGIN-003, FR-THEME-010
    #[test]
    fn plugins_and_file_indexes_are_off_unless_turned_on() {
        for parse in [
            plugins_enabled,
            plugin_file_indexes_enabled,
            theme_file_indexes_enabled,
        ] {
            assert_eq!(parse(None), Ok(false));
            assert_eq!(parse(Some("  ")), Ok(false));
            assert_eq!(parse(Some("off")), Ok(false));
            assert_eq!(parse(Some(" on ")), Ok(true));
            for invalid in ["true", "1", "ON", "enabled", "of"] {
                assert!(parse(Some(invalid)).is_err(), "{invalid}");
            }
        }
        assert!(
            plugins_enabled(Some("yes"))
                .unwrap_err()
                .contains("PLANRS_PLUGINS")
        );
        assert!(
            plugin_file_indexes_enabled(Some("yes"))
                .unwrap_err()
                .contains("PLANRS_PLUGIN_FILE_INDEXES")
        );
        assert!(
            theme_file_indexes_enabled(Some("yes"))
                .unwrap_err()
                .contains("PLANRS_THEME_FILE_INDEXES")
        );
    }

    // FR-PLUGIN-032
    #[test]
    fn the_secret_key_is_32_bytes_of_hex_or_base64_or_absent() {
        assert!(secret_key(None).unwrap().is_none());
        assert!(secret_key(Some(" ")).unwrap().is_none());
        let key = SecretKey::generate_base64();
        assert!(secret_key(Some(&format!(" {key} "))).unwrap().is_some());
        let hex = "0123456789abcdef".repeat(4);
        assert!(secret_key(Some(&hex)).unwrap().is_some());
        for invalid in ["not base64!", "c2hvcnQ=", &format!("{key}AAAA"), &hex[1..]] {
            let error = secret_key(Some(invalid)).unwrap_err();
            assert!(error.contains("PLANRS_SECRET_KEY"), "{error}");
            assert!(!error.contains(invalid), "the key is not repeated");
        }
    }

    // FR-BLOB-040
    #[test]
    fn blob_dir_comes_from_the_environment_or_the_default() {
        assert_eq!(blob_dir(None), PathBuf::from("data/blobs"));
        assert_eq!(blob_dir(Some(OsStr::new(""))), PathBuf::from("data/blobs"));
        assert_eq!(
            blob_dir(Some(OsStr::new("/srv/planrs/blobs"))),
            PathBuf::from("/srv/planrs/blobs")
        );
    }
}
