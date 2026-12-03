use std::{fmt, ops::Deref, str::FromStr};

use serde::{Deserialize, Serialize};
use uuid::Uuid;

macro_rules! uuid_id {
    ($(#[$attribute:meta])* $name:ident) => {
        $(#[$attribute])*
        #[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
        #[serde(transparent)]
        pub struct $name(Uuid);

        impl $name {
            /// Generate a new time-ordered UUID (version 7).
            pub fn new() -> Self {
                Self(Uuid::now_v7())
            }

            pub fn parse(value: &str) -> Result<Self, uuid::Error> {
                Uuid::parse_str(value).map(Self)
            }

            pub fn as_uuid(&self) -> Uuid {
                self.0
            }

            pub fn into_uuid(self) -> Uuid {
                self.0
            }
        }

        impl Default for $name {
            fn default() -> Self {
                Self::new()
            }
        }

        impl fmt::Display for $name {
            fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
                self.0.fmt(formatter)
            }
        }

        impl FromStr for $name {
            type Err = uuid::Error;

            fn from_str(value: &str) -> Result<Self, Self::Err> {
                Self::parse(value)
            }
        }

        impl TryFrom<String> for $name {
            type Error = uuid::Error;

            fn try_from(value: String) -> Result<Self, Self::Error> {
                Self::parse(&value)
            }
        }

        impl TryFrom<&str> for $name {
            type Error = uuid::Error;

            fn try_from(value: &str) -> Result<Self, Self::Error> {
                Self::parse(value)
            }
        }

        impl From<Uuid> for $name {
            fn from(value: Uuid) -> Self {
                Self(value)
            }
        }

        impl From<$name> for Uuid {
            fn from(value: $name) -> Self {
                value.0
            }
        }

        impl AsRef<Uuid> for $name {
            fn as_ref(&self) -> &Uuid {
                &self.0
            }
        }

        impl Deref for $name {
            type Target = Uuid;

            fn deref(&self) -> &Self::Target {
                &self.0
            }
        }
    };
}

uuid_id! {
    /// Stable identifier for a workspace user.
    UserId
}

uuid_id! {
    /// Stable identifier for a document.
    DocumentId
}

uuid_id! {
    /// Stable identifier for a page section.
    PageSectionId
}

uuid_id! {
    /// Stable identifier for a workspace invitation.
    InvitationId
}

/// Subject of an access relation: a concrete user, a workspace role, or the
/// public wildcard used for link access.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct SubjectId(String);

impl SubjectId {
    pub const PUBLIC: &'static str = "*";
    pub const ROLE_PREFIX: &'static str = "role:";

    pub fn public() -> Self {
        Self(Self::PUBLIC.to_string())
    }

    pub fn user(id: UserId) -> Self {
        Self(id.to_string())
    }

    /// A grant that applies to every user with the given workspace role.
    pub fn role(name: &str) -> Self {
        Self(format!("{}{name}", Self::ROLE_PREFIX))
    }

    pub fn parse(value: &str) -> Result<Self, String> {
        if value == Self::PUBLIC {
            return Ok(Self::public());
        }
        if let Some(role) = value.strip_prefix(Self::ROLE_PREFIX) {
            if !role.is_empty()
                && role.chars().all(|ch| {
                    ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == '_' || ch == '-'
                })
            {
                return Ok(Self(value.to_string()));
            }
            return Err(format!("invalid subject role: {role}"));
        }
        UserId::parse(value)
            .map(Self::user)
            .map_err(|error| format!("invalid subject id: {error}"))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }

    pub fn user_id(&self) -> Option<UserId> {
        UserId::parse(&self.0).ok()
    }

    pub fn role_name(&self) -> Option<&str> {
        self.0.strip_prefix(Self::ROLE_PREFIX)
    }

    pub fn is_role(&self) -> bool {
        self.role_name().is_some()
    }

    pub fn is_public(&self) -> bool {
        self.0 == Self::PUBLIC
    }
}

impl fmt::Display for SubjectId {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.0.fmt(formatter)
    }
}

impl FromStr for SubjectId {
    type Err = String;

    fn from_str(value: &str) -> Result<Self, Self::Err> {
        Self::parse(value)
    }
}

impl AsRef<str> for SubjectId {
    fn as_ref(&self) -> &str {
        &self.0
    }
}

impl Serialize for SubjectId {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        serializer.serialize_str(&self.0)
    }
}

impl<'de> Deserialize<'de> for SubjectId {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        let value = String::deserialize(deserializer)?;
        Self::parse(&value).map_err(serde::de::Error::custom)
    }
}

/// Identifier of an access-control object. The value is a document UUID or a
/// folder filter key; the relation's `object_type` selects the interpretation.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(transparent)]
pub struct ObjectId(String);

impl ObjectId {
    pub fn document(id: DocumentId) -> Self {
        Self(id.to_string())
    }

    pub fn folder(key: &str) -> Self {
        Self(key.to_string())
    }

    pub fn parse(value: impl Into<String>) -> Self {
        Self(value.into())
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }

    pub fn document_id(&self) -> Option<DocumentId> {
        DocumentId::parse(&self.0).ok()
    }
}

impl From<String> for ObjectId {
    fn from(value: String) -> Self {
        Self(value)
    }
}

impl From<&str> for ObjectId {
    fn from(value: &str) -> Self {
        Self(value.to_string())
    }
}

impl fmt::Display for ObjectId {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.0.fmt(formatter)
    }
}

impl FromStr for ObjectId {
    type Err = std::convert::Infallible;

    fn from_str(value: &str) -> Result<Self, Self::Err> {
        Ok(Self::from(value))
    }
}

impl AsRef<str> for ObjectId {
    fn as_ref(&self) -> &str {
        &self.0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn role_subjects_accept_dynamic_names() {
        let role = SubjectId::parse("role:auditor").unwrap();
        assert_eq!(role.as_str(), "role:auditor");
        assert_eq!(role.role_name(), Some("auditor"));
        assert!(role.is_role());
        assert_eq!(role.user_id(), None);
    }

    #[test]
    fn role_subjects_reject_empty_or_unsafe_names() {
        assert!(SubjectId::parse("role:").is_err());
        assert!(SubjectId::parse("role:Auditor").is_err());
        assert!(SubjectId::parse("role:auditor/admin").is_err());
    }
}
