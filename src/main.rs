use std::sync::Arc;

use planrs::{
    adapters,
    controller::{controller::Controller, onboarding::Onboarding},
    ports::repository::AccountRepository,
};

use tracing::{debug, info};
use tracing_subscriber::{layer::SubscriberExt, util::SubscriberInitExt};

#[tokio::main]
async fn main() {
    tracing_subscriber::registry()
        .with(tracing_subscriber::fmt::layer())
        .init();

    info!("Starting application");

    let account_repository = adapters::repository::InMemoryAccountRepository::new();
    let onboarding_repository = adapters::repository::InMemoryOnboardingRepository::new();

    let onboarding = Onboarding::builder()
        .account_repository(Arc::new(account_repository) as Arc<dyn AccountRepository>)
        .onboarding_repository(Arc::new(onboarding_repository))
        .build();

    match onboarding.run().await {
        Ok(false) => {}
        Ok(true) => info!("Onboarding completed successfully"),
        Err(e) => eprintln!("Onboarding error: {}", e),
    }

    let controller = Controller::new();

    let controller_loop = tokio::spawn(async move {
        if let Err(e) = controller.run().await {
            eprintln!("Controller error: {:?}", e);
        }
    });

    tokio::select! {
        _ = tokio::signal::ctrl_c() => {
            debug!("Received Ctrl+C signal");
        }
        _ = controller_loop => {
            debug!("Controller loop has finished");
        }
    }

    info!("Shutdown successful");
}
