use std::sync::Arc;

use planrs::{
    adapters::repository,
    controller::{
        onboarding::Onboarding,
        router::{self, Dependencies},
    },
};

use tracing::info;
use tracing_subscriber::{layer::SubscriberExt, util::SubscriberInitExt};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::registry()
        .with(tracing_subscriber::fmt::layer())
        .init();

    info!("Starting application");

    let account_repository = Arc::new(repository::InMemoryAccountRepository::new());
    let onboarding_repository = Arc::new(repository::InMemoryOnboardingRepository::new());

    let onboarding = Onboarding::builder()
        .account_repository(account_repository.clone())
        .onboarding_repository(onboarding_repository)
        .build();

    match onboarding.run().await {
        Ok(false) => {}
        Ok(true) => info!("Onboarding completed successfully"),
        Err(e) => eprintln!("Onboarding error: {}", e),
    }

    let router = router::router(Dependencies { account_repository });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:3000").await?;
    info!("Listening on {}", listener.local_addr()?);

    axum::serve(listener, router)
        .with_graceful_shutdown(async {
            tokio::signal::ctrl_c()
                .await
                .expect("failed to listen for Ctrl+C");
        })
        .await?;
    info!("Shutdown successful");
    Ok(())
}
