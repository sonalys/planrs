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
    UserId
}

uuid_id! {
    DocumentId
}

uuid_id! {
    PageSectionId
}

uuid_id! {
    InvitationId
}
fn is_canonical_lowercase_uuid(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.len() != 36
        || bytes[8] != b'-'
        || bytes[13] != b'-'
        || bytes[18] != b'-'
        || bytes[23] != b'-'
    {
        return false;
    }
    for (idx, &byte) in bytes.iter().enumerate() {
        if matches!(idx, 8 | 13 | 18 | 23) {
            continue;
        }
        if !matches!(byte, b'0'..=b'9' | b'a'..=b'f') {
            return false;
        }
    }
    true
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct SubjectId(String);

impl SubjectId {
    pub const PUBLIC: &'static str = "*";
    pub const INHERIT: &'static str = "inherit";
    pub const GROUP_PREFIX: &'static str = "group:";

    pub fn public() -> Self {
        Self(Self::PUBLIC.to_string())
    }
    pub fn inherit() -> Self {
        Self(Self::INHERIT.to_string())
    }

    pub fn user(id: UserId) -> Self {
        Self(id.to_string())
    }
    pub fn group(name: &str) -> Self {
        Self(format!("{}{name}", Self::GROUP_PREFIX))
    }

    pub fn parse(value: &str) -> Result<Self, String> {
        if value == Self::PUBLIC {
            return Ok(Self::public());
        }
        if value == Self::INHERIT {
            return Ok(Self::inherit());
        }
        if let Some(group) = value.strip_prefix(Self::GROUP_PREFIX) {
            if !group.is_empty()
                && group.chars().all(|ch| {
                    ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == '_' || ch == '-'
                })
            {
                return Ok(Self(value.to_string()));
            }
            return Err(format!("invalid subject group: {group}"));
        }
        if is_canonical_lowercase_uuid(value) {
            return Ok(Self(value.to_owned()));
        }
        UserId::parse(value)
            .map(Self::user)
            .map_err(|error| format!("invalid subject id: {error}"))
    }

    fn parse_owned(value: String) -> Result<Self, String> {
        if value == Self::PUBLIC || value == Self::INHERIT {
            return Ok(Self(value));
        }
        if let Some(group) = value.strip_prefix(Self::GROUP_PREFIX) {
            if !group.is_empty()
                && group.chars().all(|ch| {
                    ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == '_' || ch == '-'
                })
            {
                return Ok(Self(value));
            }
            return Err(format!("invalid subject group: {group}"));
        }
        if is_canonical_lowercase_uuid(&value) {
            return Ok(Self(value));
        }
        UserId::parse(&value)
            .map(Self::user)
            .map_err(|error| format!("invalid subject id: {error}"))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }

    pub fn user_id(&self) -> Option<UserId> {
        UserId::parse(&self.0).ok()
    }

    pub fn group_name(&self) -> Option<&str> {
        self.0.strip_prefix(Self::GROUP_PREFIX)
    }

    pub fn is_group(&self) -> bool {
        self.group_name().is_some()
    }

    pub fn is_public(&self) -> bool {
        self.0 == Self::PUBLIC
    }

    pub fn is_inherit(&self) -> bool {
        self.0 == Self::INHERIT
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
        struct SubjectIdVisitor;

        impl serde::de::Visitor<'_> for SubjectIdVisitor {
            type Value = SubjectId;

            fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
                formatter.write_str("a subject id string")
            }

            fn visit_str<E: serde::de::Error>(self, value: &str) -> Result<Self::Value, E> {
                SubjectId::parse(value).map_err(serde::de::Error::custom)
            }

            fn visit_string<E: serde::de::Error>(self, value: String) -> Result<Self::Value, E> {
                SubjectId::parse_owned(value).map_err(serde::de::Error::custom)
            }
        }

        deserializer.deserialize_str(SubjectIdVisitor)
    }
}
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
    fn group_subjects_accept_dynamic_names() {
        let group = SubjectId::parse("group:auditor").unwrap();
        assert_eq!(group.as_str(), "group:auditor");
        assert_eq!(group.group_name(), Some("auditor"));
        assert!(group.is_group());
        assert_eq!(group.user_id(), None);
    }

    #[test]
    fn inherit_subject_parses_and_identifies_itself() {
        let inherit = SubjectId::parse("inherit").unwrap();
        assert_eq!(inherit, SubjectId::inherit());
        assert!(inherit.is_inherit());
        assert!(!inherit.is_public());
        assert!(!inherit.is_group());
        assert_eq!(inherit.user_id(), None);
    }

    #[test]
    fn group_subjects_reject_empty_or_unsafe_names() {
        assert!(SubjectId::parse("group:").is_err());
        assert!(SubjectId::parse("group:Auditor").is_err());
        assert!(SubjectId::parse("group:auditor/admin").is_err());
        assert!(SubjectId::parse("role:member").is_err());
    }

    #[test]
    fn user_subjects_parse_canonical_and_non_canonical_uuids() {
        let uid = UserId::new();
        let canonical = uid.to_string();
        let upper = canonical.to_uppercase();
        let compact = canonical.replace('-', "");

        assert_eq!(SubjectId::parse(&canonical).unwrap().as_str(), canonical);
        assert_eq!(SubjectId::parse(&upper).unwrap().as_str(), canonical);
        assert_eq!(SubjectId::parse(&compact).unwrap().as_str(), canonical);
        assert!(SubjectId::parse("0190a000-0000-7000-8000-00000000000g").is_err());
        assert!(SubjectId::parse("0190a000-0000-7000-8000-00000000000").is_err());

        let from_json: SubjectId = serde_json::from_str(&format!("\"{upper}\"")).unwrap();
        assert_eq!(from_json.as_str(), canonical);
        let from_json_canon: SubjectId = serde_json::from_str(&format!("\"{canonical}\"")).unwrap();
        assert_eq!(from_json_canon.as_str(), canonical);
        let public_json: SubjectId = serde_json::from_str("\"*\"").unwrap();
        assert!(public_json.is_public());
        let group_json: SubjectId = serde_json::from_str("\"group:ops\"").unwrap();
        assert_eq!(group_json.group_name(), Some("ops"));
    }
}
