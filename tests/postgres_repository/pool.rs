//! Demand-driven PostgreSQL connection pool warming and idle draining
//! (`NFR-RELIABILITY-043`).

use std::time::Duration;

use planrs::{
    adapters::postgres::PoolConfig,
    ports::{pool_demand::SessionDemandGuard, repository::UserRepository},
};

use crate::harness::with_configured_database;

async fn wait_for(timeout: Duration, mut predicate: impl FnMut() -> bool) -> bool {
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        if predicate() {
            return true;
        }
        if tokio::time::Instant::now() >= deadline {
            return false;
        }
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
}

// NFR-RELIABILITY-043
#[tokio::test]
async fn ws_demand_warms_postgres_pool_and_drains_to_zero_when_idle() {
    let config = PoolConfig {
        warm_connections: 4,
        max_connections: 4,
        idle_timeout: Duration::from_millis(500),
        warm_check_interval: Duration::from_millis(500),
        ..PoolConfig::default()
    };
    with_configured_database(config, |database| async move {
        // Without any WebSocket demand, `connect_with` starts with only its
        // connectivity-check connection (not `warm_connections`) and drains to
        // 0 once `idle_timeout` elapses.
        assert!(
            database.repository.pool_size() <= 1,
            "cold startup must not pre-warm all slots"
        );
        assert!(
            wait_for(Duration::from_secs(3), || {
                database.repository.pool_size() == 0 && database.repository.pool_idle() == 0
            })
            .await,
            "initial startup connection should drain to 0 when idle (size={}, idle={})",
            database.repository.pool_size(),
            database.repository.pool_idle()
        );

        // Opening a WebSocket session warms the pool up to `warm_connections`.
        let demand = database.repository.pool_demand();
        let session = SessionDemandGuard::acquire(Some(&demand));
        assert!(
            wait_for(Duration::from_secs(5), || {
                database.repository.pool_size() == 4 && database.repository.pool_idle() == 4
            })
            .await,
            "active WebSocket session should warm pool to 4 (size={}, idle={})",
            database.repository.pool_size(),
            database.repository.pool_idle()
        );

        // A brief reconnect within `idle_timeout` keeps the warm pool intact.
        drop(session);
        tokio::time::sleep(Duration::from_millis(60)).await;
        let reconnected = SessionDemandGuard::acquire(Some(&demand));
        assert_eq!(database.repository.pool_size(), 4);

        // Closing the last session and letting the grace window expire drains
        // every idle connection down to 0.
        drop(reconnected);
        assert!(
            wait_for(Duration::from_secs(3), || {
                database.repository.pool_size() == 0 && database.repository.pool_idle() == 0
            })
            .await,
            "pool should drain to 0 after grace window (size={}, idle={})",
            database.repository.pool_size(),
            database.repository.pool_idle()
        );

        // Queries still work seamlessly from a 0-connection pool and drain
        // back down to 0 once idle again.
        let users = database.repository.list_users().await.unwrap();
        assert!(users.is_empty());
        assert!(
            wait_for(Duration::from_secs(3), || {
                database.repository.pool_size() == 0 && database.repository.pool_idle() == 0
            })
            .await,
            "cold query connection should drain back to 0 when idle (size={}, idle={})",
            database.repository.pool_size(),
            database.repository.pool_idle()
        );
    })
    .await;
}
