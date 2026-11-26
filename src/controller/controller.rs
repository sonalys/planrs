use tracing::info;

pub struct Controller {}

#[derive(Debug, thiserror::Error)]
pub enum ControllerError {
    #[error("Initialization error: {0}")]
    InitializationError(String),
    #[error("Runtime error: {0}")]
    RuntimeError(String),
}

impl Controller {
    pub fn new() -> Self {
        Self {}
    }

    pub async fn run(&self) -> Result<(), ControllerError> {
        info!("Controller is running");

        loop {
            tokio::time::sleep(std::time::Duration::from_secs(1)).await;
        }
    }
}

impl Default for Controller {
    fn default() -> Self {
        Self::new()
    }
}
