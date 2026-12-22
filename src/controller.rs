pub(crate) mod access;
mod android;
mod apk_inject;
mod automations;
mod avatars;
mod awareness;
pub mod blobs;
pub(crate) mod error;
pub(crate) mod events;
mod graphql;
mod groups;
mod hub;
mod invitations;
mod link_previews;
pub(crate) mod notifications;
mod oidc;
mod plugins;
pub(crate) mod push;
mod repositories;
pub mod router;
mod session;
mod setup;
mod themes;
mod users;
mod ws_codec;
mod ws_messages;
mod ws_protocol;
mod ws_session;

#[cfg(test)]
mod android_tests;
#[cfg(test)]
mod automations_tests;
#[cfg(test)]
mod blobs_tests;
#[cfg(test)]
mod groups_tests;
#[cfg(test)]
mod link_previews_tests;
#[cfg(test)]
mod oidc_tests;
#[cfg(test)]
mod plugins_tests;
#[cfg(test)]
mod tests;
#[cfg(test)]
mod themes_tests;
#[cfg(test)]
mod ws_test_client;
