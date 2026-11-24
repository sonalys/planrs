use planrs::{
    adapters,
    controller::controller,
    ports::{self, repository::AccountRepository},
};

use rand::distr::{Alphanumeric, SampleString};
use tracing::info;
use tracing_subscriber::{layer::SubscriberExt, util::SubscriberInitExt};

#[tokio::main]
async fn main() {
    tracing_subscriber::registry()
        .with(tracing_subscriber::fmt::layer())
        .init();

    info!("Starting application");

    let controller = controller::Controller::new();

    let controller_loop = tokio::spawn(async move {
        if let Err(e) = controller.run().await {
            eprintln!("Controller error: {:?}", e);
        }
    });

    let repository = adapters::repository::InMemoryAccountRepository::new();

    let random_username = Alphanumeric.sample_string(&mut rand::rng(), 5);
    let random_password = Alphanumeric.sample_string(&mut rand::rng(), 5);

    let account = ports::repository::Account::builder()
        .id("1".to_string())
        .username(random_username)
        .password(random_password)
        .build();

    info!(
        username = account.username.clone(),
        password = account.password.clone(),
        "Created onboarding account",
    );

    match repository.create_account(account).await {
        Ok(_) => info!("Created account successfully"),
        Err(e) => eprintln!("Failed to create account: {}", e),
    }

    tokio::select! {
        _ = tokio::signal::ctrl_c() => {
            info!("Received Ctrl+C signal");
        }
        _ = controller_loop => {
            info!("Controller loop has finished");
        }
    }

    info!("Shutdown successful");
}
