//! The HTTP, GraphQL, and WebSocket surface of the server.

mod access;
mod automations;
mod awareness;
pub mod blobs;
mod documents;
mod error;
mod events;
mod graphql;
mod hub;
mod invitations;
mod link_previews;
mod oidc;
pub mod onboarding;
pub mod password;
mod plugins;
mod roles;
pub mod router;
mod session;
mod setup;
mod users;
mod workspace;
mod ws_codec;
mod ws_messages;
mod ws_protocol;
mod ws_session;

#[cfg(test)]
mod automations_tests;
#[cfg(test)]
mod blobs_tests;
#[cfg(test)]
mod link_previews_tests;
#[cfg(test)]
mod oidc_tests;
#[cfg(test)]
mod plugins_tests;
#[cfg(test)]
mod roles_tests;
#[cfg(test)]
mod tests;
#[cfg(test)]
mod ws_test_client;
