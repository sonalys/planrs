use super::ws_codec::{Reader, Writer};
#[allow(unused_imports)]
use crate::crdt::SectionType;
#[allow(unused_imports)]
use crate::ports::repository::{DocumentId, ObjectId, SubjectId, UserId};
use bytes::Bytes;
#[allow(unused_imports)]
use std::collections::BTreeMap;
use uuid::Uuid;

pub(super) const WIRE_VERSION: u32 = 13;

pub(super) const WIRE_MISMATCH_CLOSE_CODE: u16 = 4426;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum Scope {
    Stream,
    Document,
    Sections,
}

#[cfg(test)]
fn read_scope(r: &mut Reader<'_>) -> Result<Scope, String> {
    match r.u8()? {
        0 => Ok(Scope::Stream),
        1 => Ok(Scope::Document),
        2 => Ok(Scope::Sections),
        tag => Err(format!("unknown Scope {tag}")),
    }
}

fn write_scope(w: &mut Writer, v: Scope) {
    w.u8(match v {
        Scope::Stream => 0,
        Scope::Document => 1,
        Scope::Sections => 2,
    });
}

#[derive(Clone, Debug, PartialEq, Eq, Hash, serde::Serialize, serde::Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub(super) enum SubscriptionMode {
    Stream,
    Document,
    Sections { sections: Vec<String> },
}

fn read_subscription_mode(r: &mut Reader<'_>) -> Result<SubscriptionMode, String> {
    match r.u8()? {
        0 => Ok(SubscriptionMode::Stream),
        1 => Ok(SubscriptionMode::Document),
        2 => Ok(SubscriptionMode::Sections {
            sections: {
                let count = r.count()?;
                let mut items = Vec::new();
                for _ in 0..count {
                    items.push(r.string()?);
                }
                items
            },
        }),
        tag => Err(format!("unknown SubscriptionMode {tag}")),
    }
}

#[cfg(test)]
fn write_subscription_mode(w: &mut Writer, v: &SubscriptionMode) -> Result<(), String> {
    match v {
        SubscriptionMode::Stream => {
            w.u8(0);
        }
        SubscriptionMode::Document => {
            w.u8(1);
        }
        SubscriptionMode::Sections { sections } => {
            w.u8(2);
            w.count(sections.len())?;
            for item1 in sections {
                w.str(item1)?;
            }
        }
    }
    Ok(())
}

#[cfg(test)]
fn read_access_relation(r: &mut Reader<'_>) -> Result<crate::auth::AccessRelation, String> {
    Ok(crate::auth::AccessRelation {
        subject_id: r
            .str()?
            .parse()
            .map_err(|error| ToString::to_string(&error))?,
        object_type: r.string()?,
        object_id: r
            .str()?
            .parse()
            .map_err(|error| ToString::to_string(&error))?,
        relation: r.string()?,
    })
}

fn write_access_relation(w: &mut Writer, v: &crate::auth::AccessRelation) -> Result<(), String> {
    w.str(AsRef::<str>::as_ref(&v.subject_id))?;
    w.str(&v.object_type)?;
    w.str(AsRef::<str>::as_ref(&v.object_id))?;
    w.str(&v.relation)?;
    Ok(())
}

fn read_set_section(r: &mut Reader<'_>) -> Result<crate::crdt::SetSection, String> {
    Ok(crate::crdt::SetSection {
        section: r.string()?,
        value: r.json()?,
    })
}

#[cfg(test)]
fn write_set_section(w: &mut Writer, v: &crate::crdt::SetSection) -> Result<(), String> {
    w.str(&v.section)?;
    w.json(&v.value)?;
    Ok(())
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub(super) enum ClientMessage {
    Update {
        document_id: DocumentId,
        #[serde(with = "super::ws_codec::base64_bytes")]
        payload: Bytes,
        epoch: i64,
    },
    Awareness {
        document_id: DocumentId,
        #[serde(with = "super::ws_codec::base64_bytes")]
        update: Bytes,
    },
    Subscribe {
        document_id: DocumentId,
        mode: SubscriptionMode,
        #[serde(with = "super::ws_codec::base64_bytes")]
        state_vector: Bytes,
        epoch: i64,
    },
    Unsubscribe {
        document_id: DocumentId,
        mode: SubscriptionMode,
    },
    AwarenessRequest {
        document_id: DocumentId,
    },
    GetSection {
        document_id: DocumentId,
        section: String,
    },
    SetSection {
        document_id: DocumentId,
        operation: crate::crdt::SetSection,
    },
    DefineShape {
        document_id: DocumentId,
        name: String,
        sections: BTreeMap<String, SectionType>,
    },
    RefreshNotifications,
}

impl ClientMessage {
    pub(super) fn read(r: &mut Reader<'_>) -> Result<Self, String> {
        match r.u8()? {
            1 => Ok(Self::Update {
                document_id: DocumentId::from(r.uuid()?),
                payload: r.bytes()?,
                epoch: r.i64()?,
            }),
            2 => Ok(Self::Awareness {
                document_id: DocumentId::from(r.uuid()?),
                update: r.bytes()?,
            }),
            3 => Ok(Self::Subscribe {
                document_id: DocumentId::from(r.uuid()?),
                mode: read_subscription_mode(r)?,
                state_vector: r.bytes()?,
                epoch: r.i64()?,
            }),
            4 => Ok(Self::Unsubscribe {
                document_id: DocumentId::from(r.uuid()?),
                mode: read_subscription_mode(r)?,
            }),
            5 => Ok(Self::AwarenessRequest {
                document_id: DocumentId::from(r.uuid()?),
            }),
            6 => Ok(Self::GetSection {
                document_id: DocumentId::from(r.uuid()?),
                section: r.string()?,
            }),
            7 => Ok(Self::SetSection {
                document_id: DocumentId::from(r.uuid()?),
                operation: read_set_section(r)?,
            }),
            8 => Ok(Self::DefineShape {
                document_id: DocumentId::from(r.uuid()?),
                name: r.string()?,
                sections: r.json()?,
            }),
            9 => Ok(Self::RefreshNotifications),
            tag => Err(format!("unknown message tag {tag}")),
        }
    }

    #[cfg(test)]
    pub(super) fn write(&self, w: &mut Writer) -> Result<(), String> {
        match self {
            Self::Update {
                document_id,
                payload,
                epoch,
            } => {
                write_client_update(w, document_id, payload, *epoch)?;
            }
            Self::Awareness {
                document_id,
                update,
            } => {
                write_client_awareness(w, document_id, update)?;
            }
            Self::Subscribe {
                document_id,
                mode,
                state_vector,
                epoch,
            } => {
                write_client_subscribe(w, document_id, mode, state_vector, *epoch)?;
            }
            Self::Unsubscribe { document_id, mode } => {
                write_client_unsubscribe(w, document_id, mode)?;
            }
            Self::AwarenessRequest { document_id } => {
                write_client_awareness_request(w, document_id);
            }
            Self::GetSection {
                document_id,
                section,
            } => {
                write_client_get_section(w, document_id, section)?;
            }
            Self::SetSection {
                document_id,
                operation,
            } => {
                write_client_set_section(w, document_id, operation)?;
            }
            Self::DefineShape {
                document_id,
                name,
                sections,
            } => {
                write_client_define_shape(w, document_id, name, sections)?;
            }
            Self::RefreshNotifications => {
                write_client_refresh_notifications(w);
            }
        }
        Ok(())
    }
}

#[cfg(test)]
pub(super) fn write_client_update(
    w: &mut Writer,
    document_id: &DocumentId,
    payload: &[u8],
    epoch: i64,
) -> Result<(), String> {
    w.u8(1);
    w.uuid(AsRef::<Uuid>::as_ref(document_id));
    w.bytes(payload)?;
    w.i64(epoch);
    Ok(())
}

#[cfg(test)]
pub(super) fn write_client_awareness(
    w: &mut Writer,
    document_id: &DocumentId,
    update: &[u8],
) -> Result<(), String> {
    w.u8(2);
    w.uuid(AsRef::<Uuid>::as_ref(document_id));
    w.bytes(update)?;
    Ok(())
}

#[cfg(test)]
pub(super) fn write_client_subscribe(
    w: &mut Writer,
    document_id: &DocumentId,
    mode: &SubscriptionMode,
    state_vector: &[u8],
    epoch: i64,
) -> Result<(), String> {
    w.u8(3);
    w.uuid(AsRef::<Uuid>::as_ref(document_id));
    write_subscription_mode(w, mode)?;
    w.bytes(state_vector)?;
    w.i64(epoch);
    Ok(())
}

#[cfg(test)]
pub(super) fn write_client_unsubscribe(
    w: &mut Writer,
    document_id: &DocumentId,
    mode: &SubscriptionMode,
) -> Result<(), String> {
    w.u8(4);
    w.uuid(AsRef::<Uuid>::as_ref(document_id));
    write_subscription_mode(w, mode)?;
    Ok(())
}

#[cfg(test)]
pub(super) fn write_client_awareness_request(w: &mut Writer, document_id: &DocumentId) {
    w.u8(5);
    w.uuid(AsRef::<Uuid>::as_ref(document_id));
}

#[cfg(test)]
pub(super) fn write_client_get_section(
    w: &mut Writer,
    document_id: &DocumentId,
    section: &str,
) -> Result<(), String> {
    w.u8(6);
    w.uuid(AsRef::<Uuid>::as_ref(document_id));
    w.str(section)?;
    Ok(())
}

#[cfg(test)]
pub(super) fn write_client_set_section(
    w: &mut Writer,
    document_id: &DocumentId,
    operation: &crate::crdt::SetSection,
) -> Result<(), String> {
    w.u8(7);
    w.uuid(AsRef::<Uuid>::as_ref(document_id));
    write_set_section(w, operation)?;
    Ok(())
}

#[cfg(test)]
pub(super) fn write_client_define_shape(
    w: &mut Writer,
    document_id: &DocumentId,
    name: &str,
    sections: &BTreeMap<String, SectionType>,
) -> Result<(), String> {
    w.u8(8);
    w.uuid(AsRef::<Uuid>::as_ref(document_id));
    w.str(name)?;
    w.json(sections)?;
    Ok(())
}

#[cfg(test)]
pub(super) fn write_client_refresh_notifications(w: &mut Writer) {
    w.u8(9);
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub(super) enum ServerMessage {
    Update {
        document_id: DocumentId,
        #[serde(with = "super::ws_codec::base64_bytes")]
        payload: Bytes,
    },
    Awareness {
        document_id: DocumentId,
        #[serde(with = "super::ws_codec::base64_bytes")]
        update: Bytes,
    },
    Subscribed {
        document_id: DocumentId,
        scope: Scope,
        last_event_id: i64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        sections: Option<Vec<String>>,
        since: bool,
        epoch: i64,
    },
    DocumentEvent {
        document_id: DocumentId,
        id: i64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        actor_id: Option<UserId>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        created_at: Option<String>,
        resync: bool,
    },
    SectionEvent {
        document_id: DocumentId,
        id: i64,
        section: String,
        present: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        value: Option<serde_json::Value>,
    },
    Section {
        document_id: DocumentId,
        section: String,
        present: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        value: Option<serde_json::Value>,
    },
    UpdateAck {
        document_id: DocumentId,
        update_id: String,
        id: i64,
    },
    UpdateRejected {
        document_id: DocumentId,
        #[serde(default)]
        update_id: Option<String>,
        message: String,
        retry: bool,
    },
    AwarenessRequest {
        document_id: DocumentId,
    },
    AccessChanged {
        relations: Vec<crate::auth::AccessRelation>,
    },
    Error {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        document_id: Option<DocumentId>,
        message: String,
    },
    NotificationsChanged {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        notification: Option<serde_json::Value>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        read_cursor: Option<serde_json::Value>,
    },
    DocumentReset {
        document_id: DocumentId,
        id: i64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        actor_id: Option<UserId>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        created_at: Option<String>,
        epoch: i64,
    },
    NotificationsSnapshot {
        items: Vec<serde_json::Value>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        next_cursor: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        read_cursor: Option<serde_json::Value>,
    },
    RecurringTasksChanged {
        checked_at_ms: i64,
        tasks: Vec<serde_json::Value>,
    },
}

impl ServerMessage {
    #[cfg(test)]
    pub(super) fn read(r: &mut Reader<'_>) -> Result<Self, String> {
        match r.u8()? {
            1 => Ok(Self::Update {
                document_id: DocumentId::from(r.uuid()?),
                payload: r.bytes()?,
            }),
            2 => Ok(Self::Awareness {
                document_id: DocumentId::from(r.uuid()?),
                update: r.bytes()?,
            }),
            3 => Ok(Self::Subscribed {
                document_id: DocumentId::from(r.uuid()?),
                scope: read_scope(r)?,
                last_event_id: r.i64()?,
                sections: if r.present()? {
                    Some({
                        let count = r.count()?;
                        let mut items = Vec::new();
                        for _ in 0..count {
                            items.push(r.string()?);
                        }
                        items
                    })
                } else {
                    None
                },
                since: r.bool()?,
                epoch: r.i64()?,
            }),
            4 => Ok(Self::DocumentEvent {
                document_id: DocumentId::from(r.uuid()?),
                id: r.i64()?,
                actor_id: if r.present()? {
                    Some(UserId::from(r.uuid()?))
                } else {
                    None
                },
                created_at: if r.present()? {
                    Some(r.string()?)
                } else {
                    None
                },
                resync: r.bool()?,
            }),
            5 => Ok(Self::SectionEvent {
                document_id: DocumentId::from(r.uuid()?),
                id: r.i64()?,
                section: r.string()?,
                present: r.bool()?,
                value: if r.present()? { Some(r.json()?) } else { None },
            }),
            6 => Ok(Self::Section {
                document_id: DocumentId::from(r.uuid()?),
                section: r.string()?,
                present: r.bool()?,
                value: if r.present()? { Some(r.json()?) } else { None },
            }),
            7 => Ok(Self::UpdateAck {
                document_id: DocumentId::from(r.uuid()?),
                update_id: r.string()?,
                id: r.i64()?,
            }),
            8 => Ok(Self::UpdateRejected {
                document_id: DocumentId::from(r.uuid()?),
                update_id: if r.present()? {
                    Some(r.string()?)
                } else {
                    None
                },
                message: r.string()?,
                retry: r.bool()?,
            }),
            9 => Ok(Self::AwarenessRequest {
                document_id: DocumentId::from(r.uuid()?),
            }),
            10 => Ok(Self::AccessChanged {
                relations: {
                    let count = r.count()?;
                    let mut items = Vec::new();
                    for _ in 0..count {
                        items.push(read_access_relation(r)?);
                    }
                    items
                },
            }),
            11 => Ok(Self::Error {
                document_id: if r.present()? {
                    Some(DocumentId::from(r.uuid()?))
                } else {
                    None
                },
                message: r.string()?,
            }),
            12 => Ok(Self::NotificationsChanged {
                notification: if r.present()? { Some(r.json()?) } else { None },
                read_cursor: if r.present()? { Some(r.json()?) } else { None },
            }),
            13 => Ok(Self::DocumentReset {
                document_id: DocumentId::from(r.uuid()?),
                id: r.i64()?,
                actor_id: if r.present()? {
                    Some(UserId::from(r.uuid()?))
                } else {
                    None
                },
                created_at: if r.present()? {
                    Some(r.string()?)
                } else {
                    None
                },
                epoch: r.i64()?,
            }),
            14 => Ok(Self::NotificationsSnapshot {
                items: {
                    let count = r.count()?;
                    let mut items = Vec::new();
                    for _ in 0..count {
                        items.push(r.json()?);
                    }
                    items
                },
                next_cursor: if r.present()? {
                    Some(r.string()?)
                } else {
                    None
                },
                read_cursor: if r.present()? { Some(r.json()?) } else { None },
            }),
            15 => Ok(Self::RecurringTasksChanged {
                checked_at_ms: r.i64()?,
                tasks: {
                    let count = r.count()?;
                    let mut items = Vec::new();
                    for _ in 0..count {
                        items.push(r.json()?);
                    }
                    items
                },
            }),
            tag => Err(format!("unknown message tag {tag}")),
        }
    }

    pub(super) fn write(&self, w: &mut Writer) -> Result<(), String> {
        match self {
            Self::Update {
                document_id,
                payload,
            } => {
                write_update(w, document_id, payload)?;
            }
            Self::Awareness {
                document_id,
                update,
            } => {
                write_awareness(w, document_id, update)?;
            }
            Self::Subscribed {
                document_id,
                scope,
                last_event_id,
                sections,
                since,
                epoch,
            } => {
                write_subscribed(
                    w,
                    document_id,
                    *scope,
                    *last_event_id,
                    sections.as_deref(),
                    *since,
                    *epoch,
                )?;
            }
            Self::DocumentEvent {
                document_id,
                id,
                actor_id,
                created_at,
                resync,
            } => {
                write_document_event(
                    w,
                    document_id,
                    *id,
                    actor_id.as_ref(),
                    created_at.as_deref(),
                    *resync,
                )?;
            }
            Self::SectionEvent {
                document_id,
                id,
                section,
                present,
                value,
            } => {
                write_section_event(w, document_id, *id, section, *present, value.as_ref())?;
            }
            Self::Section {
                document_id,
                section,
                present,
                value,
            } => {
                write_section(w, document_id, section, *present, value.as_ref())?;
            }
            Self::UpdateAck {
                document_id,
                update_id,
                id,
            } => {
                write_update_ack(w, document_id, update_id, *id)?;
            }
            Self::UpdateRejected {
                document_id,
                update_id,
                message,
                retry,
            } => {
                write_update_rejected(w, document_id, update_id.as_deref(), message, *retry)?;
            }
            Self::AwarenessRequest { document_id } => {
                write_awareness_request(w, document_id);
            }
            Self::AccessChanged { relations } => {
                write_access_changed(w, relations)?;
            }
            Self::Error {
                document_id,
                message,
            } => {
                write_error(w, document_id.as_ref(), message)?;
            }
            Self::NotificationsChanged {
                notification,
                read_cursor,
            } => {
                write_notifications_changed(w, notification.as_ref(), read_cursor.as_ref())?;
            }
            Self::DocumentReset {
                document_id,
                id,
                actor_id,
                created_at,
                epoch,
            } => {
                write_document_reset(
                    w,
                    document_id,
                    *id,
                    actor_id.as_ref(),
                    created_at.as_deref(),
                    *epoch,
                )?;
            }
            Self::NotificationsSnapshot {
                items,
                next_cursor,
                read_cursor,
            } => {
                write_notifications_snapshot(
                    w,
                    items,
                    next_cursor.as_deref(),
                    read_cursor.as_ref(),
                )?;
            }
            Self::RecurringTasksChanged {
                checked_at_ms,
                tasks,
            } => {
                write_recurring_tasks_changed(w, *checked_at_ms, tasks)?;
            }
        }
        Ok(())
    }
}

pub(super) fn write_update(
    w: &mut Writer,
    document_id: &DocumentId,
    payload: &[u8],
) -> Result<(), String> {
    w.u8(1);
    w.uuid(AsRef::<Uuid>::as_ref(document_id));
    w.bytes(payload)?;
    Ok(())
}

pub(super) fn write_awareness(
    w: &mut Writer,
    document_id: &DocumentId,
    update: &[u8],
) -> Result<(), String> {
    w.u8(2);
    w.uuid(AsRef::<Uuid>::as_ref(document_id));
    w.bytes(update)?;
    Ok(())
}

pub(super) fn write_subscribed(
    w: &mut Writer,
    document_id: &DocumentId,
    scope: Scope,
    last_event_id: i64,
    sections: Option<&[String]>,
    since: bool,
    epoch: i64,
) -> Result<(), String> {
    w.u8(3);
    w.uuid(AsRef::<Uuid>::as_ref(document_id));
    write_scope(w, scope);
    w.i64(last_event_id);
    match sections {
        Some(value1) => {
            w.u8(1);
            w.count(value1.len())?;
            for item2 in value1 {
                w.str(item2)?;
            }
        }
        None => w.u8(0),
    }
    w.bool(since);
    w.i64(epoch);
    Ok(())
}

pub(super) fn write_document_event(
    w: &mut Writer,
    document_id: &DocumentId,
    id: i64,
    actor_id: Option<&UserId>,
    created_at: Option<&str>,
    resync: bool,
) -> Result<(), String> {
    w.u8(4);
    w.uuid(AsRef::<Uuid>::as_ref(document_id));
    w.i64(id);
    match actor_id {
        Some(value1) => {
            w.u8(1);
            w.uuid(AsRef::<Uuid>::as_ref(value1));
        }
        None => w.u8(0),
    }
    match created_at {
        Some(value1) => {
            w.u8(1);
            w.str(value1)?;
        }
        None => w.u8(0),
    }
    w.bool(resync);
    Ok(())
}

pub(super) fn write_section_event(
    w: &mut Writer,
    document_id: &DocumentId,
    id: i64,
    section: &str,
    present: bool,
    value: Option<&serde_json::Value>,
) -> Result<(), String> {
    w.u8(5);
    w.uuid(AsRef::<Uuid>::as_ref(document_id));
    w.i64(id);
    w.str(section)?;
    w.bool(present);
    match value {
        Some(value1) => {
            w.u8(1);
            w.json(value1)?;
        }
        None => w.u8(0),
    }
    Ok(())
}

pub(super) fn write_section(
    w: &mut Writer,
    document_id: &DocumentId,
    section: &str,
    present: bool,
    value: Option<&serde_json::Value>,
) -> Result<(), String> {
    w.u8(6);
    w.uuid(AsRef::<Uuid>::as_ref(document_id));
    w.str(section)?;
    w.bool(present);
    match value {
        Some(value1) => {
            w.u8(1);
            w.json(value1)?;
        }
        None => w.u8(0),
    }
    Ok(())
}

pub(super) fn write_update_ack(
    w: &mut Writer,
    document_id: &DocumentId,
    update_id: &str,
    id: i64,
) -> Result<(), String> {
    w.u8(7);
    w.uuid(AsRef::<Uuid>::as_ref(document_id));
    w.str(update_id)?;
    w.i64(id);
    Ok(())
}

pub(super) fn write_update_rejected(
    w: &mut Writer,
    document_id: &DocumentId,
    update_id: Option<&str>,
    message: &str,
    retry: bool,
) -> Result<(), String> {
    w.u8(8);
    w.uuid(AsRef::<Uuid>::as_ref(document_id));
    match update_id {
        Some(value1) => {
            w.u8(1);
            w.str(value1)?;
        }
        None => w.u8(0),
    }
    w.str(message)?;
    w.bool(retry);
    Ok(())
}

pub(super) fn write_awareness_request(w: &mut Writer, document_id: &DocumentId) {
    w.u8(9);
    w.uuid(AsRef::<Uuid>::as_ref(document_id));
}

pub(super) fn write_access_changed(
    w: &mut Writer,
    relations: &[crate::auth::AccessRelation],
) -> Result<(), String> {
    w.u8(10);
    w.count(relations.len())?;
    for item1 in relations {
        write_access_relation(w, item1)?;
    }
    Ok(())
}

pub(super) fn write_error(
    w: &mut Writer,
    document_id: Option<&DocumentId>,
    message: &str,
) -> Result<(), String> {
    w.u8(11);
    match document_id {
        Some(value1) => {
            w.u8(1);
            w.uuid(AsRef::<Uuid>::as_ref(value1));
        }
        None => w.u8(0),
    }
    w.str(message)?;
    Ok(())
}

pub(super) fn write_notifications_changed(
    w: &mut Writer,
    notification: Option<&serde_json::Value>,
    read_cursor: Option<&serde_json::Value>,
) -> Result<(), String> {
    w.u8(12);
    match notification {
        Some(value1) => {
            w.u8(1);
            w.json(value1)?;
        }
        None => w.u8(0),
    }
    match read_cursor {
        Some(value1) => {
            w.u8(1);
            w.json(value1)?;
        }
        None => w.u8(0),
    }
    Ok(())
}

pub(super) fn write_document_reset(
    w: &mut Writer,
    document_id: &DocumentId,
    id: i64,
    actor_id: Option<&UserId>,
    created_at: Option<&str>,
    epoch: i64,
) -> Result<(), String> {
    w.u8(13);
    w.uuid(AsRef::<Uuid>::as_ref(document_id));
    w.i64(id);
    match actor_id {
        Some(value1) => {
            w.u8(1);
            w.uuid(AsRef::<Uuid>::as_ref(value1));
        }
        None => w.u8(0),
    }
    match created_at {
        Some(value1) => {
            w.u8(1);
            w.str(value1)?;
        }
        None => w.u8(0),
    }
    w.i64(epoch);
    Ok(())
}

pub(super) fn write_notifications_snapshot(
    w: &mut Writer,
    items: &[serde_json::Value],
    next_cursor: Option<&str>,
    read_cursor: Option<&serde_json::Value>,
) -> Result<(), String> {
    w.u8(14);
    w.count(items.len())?;
    for item1 in items {
        w.json(item1)?;
    }
    match next_cursor {
        Some(value1) => {
            w.u8(1);
            w.str(value1)?;
        }
        None => w.u8(0),
    }
    match read_cursor {
        Some(value1) => {
            w.u8(1);
            w.json(value1)?;
        }
        None => w.u8(0),
    }
    Ok(())
}

pub(super) fn write_recurring_tasks_changed(
    w: &mut Writer,
    checked_at_ms: i64,
    tasks: &[serde_json::Value],
) -> Result<(), String> {
    w.u8(15);
    w.i64(checked_at_ms);
    w.count(tasks.len())?;
    for item1 in tasks {
        w.json(item1)?;
    }
    Ok(())
}
