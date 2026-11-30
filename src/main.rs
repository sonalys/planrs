use planrs::{
    adapters::postgres::PostgresRepository,
    controller::{
        onboarding::Onboarding,
        router::{self, Dependencies},
    },
    ports::repository::{
        AccessRepository, DocumentBatchWriter, DocumentRepository, InvitationRepository,
        OnboardingRepository, SessionRepository, UserRepository,
    },
};
use std::{env, sync::Arc, time::Duration};

use chrono::{Duration as ChronoDuration, Utc};
use tracing::{Instrument, error, info};

const TRASH_RETENTION_DAYS: i64 = 30;
const UPDATE_RETENTION_DAYS: i64 = 30;
const KEPT_UPDATES_PER_DOCUMENT: i64 = 100;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let _telemetry = planrs::telemetry::init()?;

    info!("Starting application");

    let database_url = env::var("DATABASE_URL")?;
    let postgres = Arc::new(PostgresRepository::connect(&database_url).await?);
    postgres.migrate().await?;
    let user_repository: Arc<dyn UserRepository> = postgres.clone();
    let document_repository: Arc<dyn DocumentRepository> = postgres.clone();
    let session_repository: Arc<dyn SessionRepository> = postgres.clone();
    let access_repository: Arc<dyn AccessRepository> = postgres.clone();
    let invitation_repository: Arc<dyn InvitationRepository> = postgres.clone();
    let document_batch_writer: Arc<dyn DocumentBatchWriter> = postgres.clone();
    let onboarding_repository: Arc<dyn OnboardingRepository> = postgres;

    let maintenance_repository = document_repository.clone();
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(60 * 60));
        loop {
            interval.tick().await;
            let tick = tracing::info_span!("maintenance.tick");
            async {
                let before = Utc::now() - ChronoDuration::days(TRASH_RETENTION_DAYS);
                match maintenance_repository.purge_trashed_before(before).await {
                    Ok(0) => {}
                    Ok(count) => info!(count, "Purged documents from the trash"),
                    Err(error) => error!(%error, "Failed to purge documents from the trash"),
                }
                let compact_before = Utc::now() - ChronoDuration::days(UPDATE_RETENTION_DAYS);
                match maintenance_repository
                    .compact_document_updates(compact_before, KEPT_UPDATES_PER_DOCUMENT)
                    .await
                {
                    Ok(0) => {}
                    Ok(count) => info!(count, "Compacted historical CRDT updates"),
                    Err(error) => error!(%error, "Failed to compact CRDT updates"),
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

    match onboarding.run().await {
        Ok(false) => {}
        Ok(true) => info!("Workspace setup is waiting for the first administrator"),
        Err(e) => eprintln!("Onboarding error: {}", e),
    }

    let router = router::router(Dependencies {
        user_repository,
        document_repository,
        session_repository,
        access_repository,
        onboarding_repository,
        invitation_repository,
        document_batch_writer,
    });
    let address = env::var("PLANRS_ADDR").unwrap_or_else(|_| "0.0.0.0:3000".to_string());
    let listener = tokio::net::TcpListener::bind(&address).await?;
    info!("Listening on {}", listener.local_addr()?);

    axum::serve(listener, router)
        .with_graceful_shutdown(shutdown_signal())
        .await?;
    info!("Shutdown successful");
    Ok(())
}

/// Waits for Ctrl+C or, in containers, the SIGTERM sent by `docker stop`.
async fn shutdown_signal() {
    let ctrl_c = async {
        tokio::signal::ctrl_c()
            .await
            .expect("failed to listen for Ctrl+C");
    };

    #[cfg(unix)]
    let terminate = async {
        tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
            .expect("failed to listen for SIGTERM")
            .recv()
            .await;
    };

    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => {}
        _ = terminate => {}
    }
}
