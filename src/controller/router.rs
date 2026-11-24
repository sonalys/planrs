use std::collections::HashMap;
use std::sync::Arc;
use std::sync::Mutex;

use axum::{
    Json, Router,
    extract::{Extension, Request, State},
    http::{
        HeaderValue, StatusCode,
        header::{COOKIE, SET_COOKIE},
    },
    middleware::{Next, from_fn_with_state},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use rand::distr::{Alphanumeric, SampleString};

use crate::ports;

pub struct Dependencies {
    pub account_repository: Arc<dyn ports::repository::AccountRepository>,
}

pub fn router(dependencies: Dependencies) -> Router {
    let state = Arc::new(AppState {
        dependencies,
        sessions: Mutex::new(HashMap::new()),
    });

    Router::new()
        .route("/login", post(login))
        .route("/whoami", get(whoami))
        .layer(from_fn_with_state(state.clone(), recover_session))
        .with_state(state)
}

struct AppState {
    dependencies: Dependencies,
    sessions: Mutex<HashMap<String, String>>,
}

#[derive(Clone, serde::Serialize)]
pub struct AuthenticatedAccount {
    pub account_id: String,
}

async fn whoami(account: Option<Extension<AuthenticatedAccount>>) -> Response {
    match account {
        Some(Extension(account)) => Json(account).into_response(),
        None => StatusCode::UNAUTHORIZED.into_response(),
    }
}

async fn recover_session(
    State(state): State<Arc<AppState>>,
    mut request: Request,
    next: Next,
) -> Response {
    let session_id = request
        .headers()
        .get(COOKIE)
        .and_then(|cookie| cookie.to_str().ok())
        .and_then(|cookie| {
            cookie.split(';').find_map(|part| {
                let (name, value) = part.trim().split_once('=')?;
                (name == "session").then_some(value)
            })
        });

    if let Some(session_id) = session_id {
        let account_id = match state.sessions.lock() {
            Ok(sessions) => sessions.get(session_id).cloned(),
            Err(_) => {
                return (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "Session store unavailable",
                )
                    .into_response();
            }
        };

        if let Some(account_id) = account_id {
            request
                .extensions_mut()
                .insert(AuthenticatedAccount { account_id });
        }
    }

    next.run(request).await
}

#[derive(serde::Deserialize)]
struct LoginRequest {
    username: String,
    password: String,
}

// Receives login and password, sets cookie through response header.
async fn login(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<LoginRequest>,
) -> Result<Response, (StatusCode, String)> {
    let account = state
        .dependencies
        .account_repository
        .get_account_by_username(&payload.username)
        .await
        .map_err(|e| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("Failed to get account: {}", e),
            )
        })?
        .ok_or_else(|| {
            (
                StatusCode::UNAUTHORIZED,
                "Invalid username or password".to_string(),
            )
        })?;

    if !account.verify_password(&payload.password) {
        return Err((
            StatusCode::UNAUTHORIZED,
            "Invalid username or password".to_string(),
        ));
    }

    let session_id = Alphanumeric.sample_string(&mut rand::rng(), 32);
    state
        .sessions
        .lock()
        .map_err(|e| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("Failed to create session: {}", e),
            )
        })?
        .insert(session_id.clone(), account.id);

    let cookie = format!("session={session_id}; HttpOnly; SameSite=Lax; Path=/; Secure");
    let mut response = "Login successful".into_response();
    response.headers_mut().insert(
        SET_COOKIE,
        HeaderValue::from_str(&cookie).map_err(|e| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("Failed to set session cookie: {}", e),
            )
        })?,
    );
    Ok(response)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        adapters::repository::InMemoryAccountRepository,
        ports::repository::{Account, AccountRepository},
    };

    #[tokio::test]
    async fn login_sets_session_cookie_only_after_password_verification() {
        let account_repository = Arc::new(InMemoryAccountRepository::new());
        account_repository
            .create_account(
                &Account::builder()
                    .id("42".to_string())
                    .username("alice".to_string())
                    .password("correct-password".to_string())
                    .build(),
            )
            .await
            .unwrap();

        let state = Arc::new(AppState {
            dependencies: Dependencies { account_repository },
            sessions: Mutex::new(HashMap::new()),
        });

        let response = login(
            State(state.clone()),
            Json(LoginRequest {
                username: "alice".to_string(),
                password: "correct-password".to_string(),
            }),
        )
        .await
        .unwrap();

        let cookie = response
            .headers()
            .get(SET_COOKIE)
            .unwrap()
            .to_str()
            .unwrap();
        assert!(cookie.starts_with("session="));
        assert!(cookie.contains("HttpOnly"));
        assert!(cookie.contains("SameSite=Lax"));
        assert!(cookie.contains("Path=/"));
        assert!(cookie.contains("Secure"));

        let session_id = cookie
            .split(';')
            .next()
            .unwrap()
            .strip_prefix("session=")
            .unwrap();
        assert_eq!(
            state
                .sessions
                .lock()
                .unwrap()
                .get(session_id)
                .map(String::as_str),
            Some("42")
        );

        let Err((status, _)) = login(
            State(state.clone()),
            Json(LoginRequest {
                username: "alice".to_string(),
                password: "wrong-password".to_string(),
            }),
        )
        .await
        else {
            panic!("invalid password should fail");
        };
        assert_eq!(status, StatusCode::UNAUTHORIZED);

        let Err((status, _)) = login(
            State(state.clone()),
            Json(LoginRequest {
                username: "unknown".to_string(),
                password: "wrong-password".to_string(),
            }),
        )
        .await
        else {
            panic!("unknown account should fail");
        };
        assert_eq!(status, StatusCode::UNAUTHORIZED);
        assert_eq!(state.sessions.lock().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn whoami_requires_a_recovered_account() {
        let response = whoami(Some(Extension(AuthenticatedAccount {
            account_id: "42".to_string(),
        })))
        .await;
        assert_eq!(response.status(), StatusCode::OK);

        let response = whoami(None).await;
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    }
}
