//! The HTTP, GraphQL, and WebSocket surface of the server.

mod access;
mod awareness;
mod documents;
mod error;
mod events;
mod graphql;
mod hub;
mod invitations;
pub mod onboarding;
pub mod password;
pub mod router;
mod session;
mod setup;
mod users;
mod workspace;
mod ws_protocol;
mod ws_session;

#[cfg(test)]
mod tests;
