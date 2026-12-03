//! The WebSocket wire format (FR-WS, DR-0052): binary frames in both
//! directions, each a sequence of tagged messages laid out for encode and
//! decode time; Yrs updates over 256 KiB travel in chunks.
//!
//! The browser's codec is `web/src/lib/api/wire.ts`. Both are checked
//! against `web/src/lib/api/wire.vectors.json` (`NFR-WS-001`).

use super::error::HandlerError;
use crate::{
    crdt::{SectionType, SetSection},
    ports::repository::{DocumentId, DocumentSectionChange, UserId},
};
use axum::extract::ws::{Message, WebSocket};
use bytes::Bytes;
use futures_util::SinkExt;
use serde_json::Value;
use std::{collections::BTreeMap, collections::HashMap, ops::Range};
use uuid::Uuid;

/// The layout both sides speak. Any change to it raises this number here and
/// in `wire.ts`; the vector test refuses a new layout under the old number.
pub(super) const WIRE_VERSION: u32 = 1;

/// The server closes a connection that speaks another wire version with this
/// code (FR-WS-002); the browser reloads (FR-WS-003).
pub(super) const WIRE_MISMATCH_CLOSE_CODE: u16 = 4426;

pub(super) const WS_CHUNK_SIZE: usize = 256 * 1024;

pub(super) const WS_CHUNK_HEADER_SIZE: usize = 40;

const MAX_WS_UPDATE_SIZE: usize = 256 * 1024 * 1024;

pub(super) const WS_CHUNK_MAGIC: &[u8; 8] = b"YRSCHNK1";

const ID_BYTES: usize = 16;

/// Tag, document id, and payload length of an `update` message.
const UPDATE_MESSAGE_HEAD: usize = 1 + ID_BYTES + 4;

/// The largest frame the server reads: one message carrying a full chunk.
pub(super) const MAX_CLIENT_FRAME: usize =
    UPDATE_MESSAGE_HEAD + WS_CHUNK_HEADER_SIZE + WS_CHUNK_SIZE;

/// Message tags from the browser.
mod client_tag {
    pub(super) const UPDATE: u8 = 1;
    pub(super) const AWARENESS: u8 = 2;
    pub(super) const SUBSCRIBE: u8 = 3;
    pub(super) const UNSUBSCRIBE: u8 = 4;
    pub(super) const AWARENESS_REQUEST: u8 = 5;
    pub(super) const GET_SECTION: u8 = 6;
    pub(super) const SET_SECTION: u8 = 7;
    pub(super) const DEFINE_SHAPE: u8 = 8;
}

/// Message tags from the server. `update` and `awareness` share their tag
/// and layout with the browser's.
mod server_tag {
    pub(super) const UPDATE: u8 = 1;
    pub(super) const AWARENESS: u8 = 2;
    pub(super) const SUBSCRIBED: u8 = 3;
    pub(super) const DOCUMENT_EVENT: u8 = 4;
    pub(super) const SECTION_EVENT: u8 = 5;
    pub(super) const SECTION: u8 = 6;
    pub(super) const UPDATE_ACK: u8 = 7;
    pub(super) const UPDATE_REJECTED: u8 = 8;
    pub(super) const AWARENESS_REQUEST: u8 = 9;
    pub(super) const ACCESS_CHANGED: u8 = 10;
    pub(super) const ERROR: u8 = 11;
}

/// A command from the browser. The serde shape is the one tests write
/// messages in; on the wire every message is binary.
#[derive(Debug, PartialEq, serde::Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub(super) enum WsClientMessage {
    Subscribe {
        document_id: DocumentId,
        mode: WsSubscriptionMode,
    },
    Unsubscribe {
        document_id: DocumentId,
        mode: WsSubscriptionMode,
    },
    DefineShape {
        document_id: DocumentId,
        name: String,
        sections: BTreeMap<String, SectionType>,
    },
    SetSection {
        document_id: DocumentId,
        operation: SetSection,
    },
    GetSection {
        document_id: DocumentId,
        section: String,
    },
    Awareness {
        document_id: DocumentId,
        #[serde(deserialize_with = "base64_bytes")]
        update: Bytes,
    },
    AwarenessRequest {
        document_id: DocumentId,
    },
}

fn base64_bytes<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<Bytes, D::Error> {
    use base64::{Engine, engine::general_purpose::STANDARD};
    let text = <String as serde::Deserialize>::deserialize(deserializer)?;
    STANDARD
        .decode(text)
        .map(Bytes::from)
        .map_err(serde::de::Error::custom)
}

impl WsClientMessage {
    pub(super) fn document_id(&self) -> DocumentId {
        match self {
            Self::Subscribe { document_id, .. }
            | Self::Unsubscribe { document_id, .. }
            | Self::DefineShape { document_id, .. }
            | Self::SetSection { document_id, .. }
            | Self::GetSection { document_id, .. }
            | Self::Awareness { document_id, .. }
            | Self::AwarenessRequest { document_id } => *document_id,
        }
    }

    pub(super) fn is_awareness(&self) -> bool {
        matches!(self, Self::Awareness { .. } | Self::AwarenessRequest { .. })
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Hash, serde::Deserialize, serde::Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub(super) enum WsSubscriptionMode {
    Stream,
    Document,
    Sections { sections: Vec<String> },
}

impl WsSubscriptionMode {
    pub(super) fn scope(&self) -> &'static str {
        match self {
            Self::Stream => "stream",
            Self::Document => "document",
            Self::Sections { .. } => "sections",
        }
    }

    pub(super) fn accepts_writes(&self) -> bool {
        matches!(self, Self::Stream | Self::Document)
    }
}

const MODE_STREAM: u8 = 0;
const MODE_DOCUMENT: u8 = 1;
const MODE_SECTIONS: u8 = 2;

fn scope_code(scope: &str) -> u8 {
    match scope {
        "stream" => MODE_STREAM,
        "document" => MODE_DOCUMENT,
        _ => MODE_SECTIONS,
    }
}

/// A message to the browser, other than an update or an awareness update.
/// The serde shape is the one tests read messages in.
#[derive(Clone, Debug, PartialEq, serde::Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub(super) enum WsServerMessage {
    /// `present` is `value.is_some()`: on the wire only the value is sent.
    Section {
        document_id: DocumentId,
        section: String,
        present: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        value: Option<Value>,
    },
    Subscribed {
        document_id: DocumentId,
        scope: &'static str,
        last_event_id: i64,
        #[serde(skip_serializing_if = "Option::is_none")]
        sections: Option<Vec<String>>,
    },
    DocumentEvent {
        document_id: DocumentId,
        id: i64,
        #[serde(skip_serializing_if = "Option::is_none")]
        actor_id: Option<UserId>,
        #[serde(skip_serializing_if = "Option::is_none")]
        created_at: Option<String>,
        resync: bool,
    },
    /// `present` is `value.is_some()`, as for `Section`.
    SectionEvent {
        document_id: DocumentId,
        id: i64,
        section: String,
        present: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        value: Option<Value>,
    },
    /// The answer to a binary update the server stored (FR-COLLAB-018),
    /// naming it by its update id (`crate::crdt::update_id`).
    UpdateAck {
        document_id: DocumentId,
        update_id: String,
        id: i64,
    },
    /// The answer to a binary update the server did not store
    /// (FR-COLLAB-018). `retry` is false only when the server will never
    /// store that update as sent. `update_id` is null only when no complete
    /// update arrived to compute it from: a transfer that broke off or was
    /// over the size limit.
    UpdateRejected {
        document_id: DocumentId,
        update_id: Option<String>,
        message: String,
        retry: bool,
    },
    AwarenessRequest {
        document_id: DocumentId,
    },
    /// Authoritative relation snapshot for this connection's subject. Sent
    /// once on connect and again whenever an admin changes a grant.
    AccessChanged {
        relations: Vec<crate::auth::AccessRelation>,
    },
    Error {
        #[serde(skip_serializing_if = "Option::is_none")]
        document_id: Option<DocumentId>,
        message: String,
    },
}

pub(super) enum WsReply {
    BroadcastUpdate,
    Direct(WsServerMessage),
    NoChange,
}

pub(super) fn section_event(
    document_id: DocumentId,
    id: i64,
    change: DocumentSectionChange,
) -> WsServerMessage {
    WsServerMessage::SectionEvent {
        document_id,
        id,
        section: change.section,
        present: change.value.is_some(),
        value: change.value,
    }
}

fn length(len: usize) -> Result<u32, String> {
    u32::try_from(len).map_err(|_| format!("A field of {len} bytes does not fit a frame"))
}

/// Builds one frame of messages to the browser (FR-WS-004).
pub(super) struct FrameWriter {
    buf: Vec<u8>,
}

impl FrameWriter {
    pub(super) fn new() -> Self {
        Self {
            buf: Vec::with_capacity(128),
        }
    }

    pub(super) fn is_empty(&self) -> bool {
        self.buf.is_empty()
    }

    pub(super) fn finish(self) -> Bytes {
        Bytes::from(self.buf)
    }

    fn put_u8(&mut self, value: u8) {
        self.buf.push(value);
    }

    fn put_bool(&mut self, value: bool) {
        self.buf.push(u8::from(value));
    }

    fn put_u32(&mut self, value: u32) {
        self.buf.extend_from_slice(&value.to_le_bytes());
    }

    fn put_i64(&mut self, value: i64) {
        self.buf.extend_from_slice(&value.to_le_bytes());
    }

    fn put_id(&mut self, id: &Uuid) {
        self.buf.extend_from_slice(id.as_bytes());
    }

    fn put_bytes(&mut self, bytes: &[u8]) -> Result<(), String> {
        self.put_u32(length(bytes.len())?);
        self.buf.extend_from_slice(bytes);
        Ok(())
    }

    fn put_str(&mut self, text: &str) -> Result<(), String> {
        self.put_bytes(text.as_bytes())
    }

    /// JSON text written in place, its length filled in after.
    fn put_json(&mut self, value: &impl serde::Serialize) -> Result<(), String> {
        let start = self.buf.len();
        self.put_u32(0);
        serde_json::to_writer(&mut self.buf, value).map_err(|error| error.to_string())?;
        let len = length(self.buf.len() - start - 4)?;
        self.buf[start..start + 4].copy_from_slice(&len.to_le_bytes());
        Ok(())
    }

    fn put_opt<T>(
        &mut self,
        value: Option<&T>,
        put: impl FnOnce(&mut Self, &T) -> Result<(), String>,
    ) -> Result<(), String>
    where
        T: ?Sized,
    {
        match value {
            None => {
                self.put_u8(0);
                Ok(())
            }
            Some(value) => {
                self.put_u8(1);
                put(self, value)
            }
        }
    }

    fn put_strs(&mut self, values: &[String]) -> Result<(), String> {
        self.put_u32(length(values.len())?);
        for value in values {
            self.put_str(value)?;
        }
        Ok(())
    }

    pub(super) fn update(&mut self, document_id: DocumentId, payload: &[u8]) -> Result<(), String> {
        self.buf.reserve(UPDATE_MESSAGE_HEAD + payload.len());
        self.put_u8(server_tag::UPDATE);
        self.put_id(&document_id);
        self.put_bytes(payload)
    }

    pub(super) fn awareness(
        &mut self,
        document_id: DocumentId,
        update: &[u8],
    ) -> Result<(), String> {
        self.buf.reserve(UPDATE_MESSAGE_HEAD + update.len());
        self.put_u8(server_tag::AWARENESS);
        self.put_id(&document_id);
        self.put_bytes(update)
    }

    /// A `section_event` from borrowed parts, so a relay need not copy the
    /// value.
    pub(super) fn section_event(
        &mut self,
        document_id: DocumentId,
        id: i64,
        section: &str,
        value: Option<&Value>,
    ) -> Result<(), String> {
        self.put_u8(server_tag::SECTION_EVENT);
        self.put_id(&document_id);
        self.put_i64(id);
        self.put_str(section)?;
        self.put_opt(value, Self::put_json)
    }

    pub(super) fn message(&mut self, message: &WsServerMessage) -> Result<(), String> {
        match message {
            WsServerMessage::Section {
                document_id,
                section,
                value,
                ..
            } => {
                self.put_u8(server_tag::SECTION);
                self.put_id(document_id);
                self.put_str(section)?;
                self.put_opt(value.as_ref(), Self::put_json)
            }
            WsServerMessage::Subscribed {
                document_id,
                scope,
                last_event_id,
                sections,
            } => {
                self.put_u8(server_tag::SUBSCRIBED);
                self.put_id(document_id);
                self.put_u8(scope_code(scope));
                self.put_i64(*last_event_id);
                self.put_opt(sections.as_deref(), Self::put_strs)
            }
            WsServerMessage::DocumentEvent {
                document_id,
                id,
                actor_id,
                created_at,
                resync,
            } => {
                self.put_u8(server_tag::DOCUMENT_EVENT);
                self.put_id(document_id);
                self.put_i64(*id);
                self.put_opt(actor_id.as_ref(), |writer, actor| {
                    writer.put_id(actor);
                    Ok(())
                })?;
                self.put_opt(created_at.as_deref(), Self::put_str)?;
                self.put_bool(*resync);
                Ok(())
            }
            WsServerMessage::SectionEvent {
                document_id,
                id,
                section,
                value,
                ..
            } => self.section_event(*document_id, *id, section, value.as_ref()),
            WsServerMessage::UpdateAck {
                document_id,
                update_id,
                id,
            } => {
                self.put_u8(server_tag::UPDATE_ACK);
                self.put_id(document_id);
                self.put_str(update_id)?;
                self.put_i64(*id);
                Ok(())
            }
            WsServerMessage::UpdateRejected {
                document_id,
                update_id,
                message,
                retry,
            } => {
                self.put_u8(server_tag::UPDATE_REJECTED);
                self.put_id(document_id);
                self.put_opt(update_id.as_deref(), Self::put_str)?;
                self.put_str(message)?;
                self.put_bool(*retry);
                Ok(())
            }
            WsServerMessage::AwarenessRequest { document_id } => {
                self.put_u8(server_tag::AWARENESS_REQUEST);
                self.put_id(document_id);
                Ok(())
            }
            WsServerMessage::AccessChanged { relations } => {
                self.put_u8(server_tag::ACCESS_CHANGED);
                self.put_u32(length(relations.len())?);
                for relation in relations {
                    self.put_str(relation.subject_id.as_str())?;
                    self.put_str(&relation.object_type)?;
                    self.put_str(relation.object_id.as_str())?;
                    self.put_str(&relation.relation)?;
                }
                Ok(())
            }
            WsServerMessage::Error {
                document_id,
                message,
            } => {
                self.put_u8(server_tag::ERROR);
                self.put_opt(document_id.as_ref(), |writer, id| {
                    writer.put_id(id);
                    Ok(())
                })?;
                self.put_str(message)
            }
        }
    }

    /// One chunk of a transfer, as an `update` message (FR-WS-007).
    fn chunk(
        &mut self,
        document_id: DocumentId,
        transfer_id: &Uuid,
        index: u32,
        chunk_count: u32,
        total_len: u64,
        chunk: &[u8],
    ) -> Result<(), String> {
        self.buf
            .reserve(UPDATE_MESSAGE_HEAD + WS_CHUNK_HEADER_SIZE + chunk.len());
        self.put_u8(server_tag::UPDATE);
        self.put_id(&document_id);
        self.put_u32(length(WS_CHUNK_HEADER_SIZE + chunk.len())?);
        self.buf.extend_from_slice(WS_CHUNK_MAGIC);
        self.put_id(transfer_id);
        self.buf.extend_from_slice(&index.to_be_bytes());
        self.buf.extend_from_slice(&chunk_count.to_be_bytes());
        self.buf.extend_from_slice(&total_len.to_be_bytes());
        self.buf.extend_from_slice(chunk);
        Ok(())
    }
}

/// The frames that carry `update` after the messages already in `head`: the
/// whole update in `head`'s frame when it fits in one chunk; otherwise its
/// first chunk there and every later chunk in a frame of its own
/// (FR-WS-007, FR-WS-008, FR-WS-009).
pub(super) fn frames_with_update(
    mut head: FrameWriter,
    document_id: DocumentId,
    update: &[u8],
) -> Result<Vec<Bytes>, String> {
    if update.len() > MAX_WS_UPDATE_SIZE {
        return Err(format!(
            "Yrs update exceeds the {} MiB transfer limit",
            MAX_WS_UPDATE_SIZE / (1024 * 1024)
        ));
    }
    if update.len() <= WS_CHUNK_SIZE {
        head.update(document_id, update)?;
        return Ok(vec![head.finish()]);
    }
    let transfer_id = Uuid::now_v7();
    let chunk_count =
        u32::try_from(update.len().div_ceil(WS_CHUNK_SIZE)).map_err(|error| error.to_string())?;
    let total_len = u64::try_from(update.len()).map_err(|error| error.to_string())?;
    let mut frames = Vec::with_capacity(chunk_count as usize);
    let mut writer = head;
    for (index, chunk) in (0u32..).zip(update.chunks(WS_CHUNK_SIZE)) {
        writer.chunk(
            document_id,
            &transfer_id,
            index,
            chunk_count,
            total_len,
            chunk,
        )?;
        frames.push(std::mem::replace(&mut writer, FrameWriter::new()).finish());
    }
    Ok(frames)
}

/// The frame of one awareness update, the same for every subscriber.
pub(super) fn awareness_frame(document_id: DocumentId, update: &[u8]) -> Result<Bytes, String> {
    let mut writer = FrameWriter::new();
    writer.awareness(document_id, update)?;
    Ok(writer.finish())
}

/// A message read from the browser.
#[derive(Debug, PartialEq)]
pub(super) enum ClientItem {
    /// A Yrs update or one chunk of it.
    Update {
        document_id: DocumentId,
        payload: Bytes,
    },
    Message(WsClientMessage),
}

/// Reads the messages of a frame from the browser in order. Stops after the
/// first message it cannot read (FR-WS-005).
pub(super) struct ClientMessages {
    frame: Bytes,
    at: usize,
}

pub(super) fn client_messages(frame: Bytes) -> ClientMessages {
    ClientMessages { frame, at: 0 }
}

impl Iterator for ClientMessages {
    /// The message and the bytes it took.
    type Item = Result<(ClientItem, usize), String>;

    fn next(&mut self) -> Option<Self::Item> {
        if self.at >= self.frame.len() {
            return None;
        }
        let start = self.at;
        let mut reader = Reader {
            frame: &self.frame,
            at: self.at,
        };
        let item = reader.client_item();
        self.at = if item.is_ok() {
            reader.at
        } else {
            self.frame.len()
        };
        Some(item.map(|item| (item, self.at - start)))
    }
}

struct Reader<'a> {
    frame: &'a Bytes,
    at: usize,
}

impl Reader<'_> {
    fn take(&mut self, len: usize) -> Result<Range<usize>, String> {
        let end = self
            .at
            .checked_add(len)
            .filter(|end| *end <= self.frame.len())
            .ok_or("the message ends early")?;
        let range = self.at..end;
        self.at = end;
        Ok(range)
    }

    fn u8(&mut self) -> Result<u8, String> {
        let range = self.take(1)?;
        Ok(self.frame[range.start])
    }

    #[cfg(test)]
    fn bool(&mut self) -> Result<bool, String> {
        match self.u8()? {
            0 => Ok(false),
            1 => Ok(true),
            other => Err(format!("{other} is not a boolean")),
        }
    }

    fn u32(&mut self) -> Result<u32, String> {
        let range = self.take(4)?;
        let mut bytes = [0; 4];
        bytes.copy_from_slice(&self.frame[range]);
        Ok(u32::from_le_bytes(bytes))
    }

    #[cfg(test)]
    fn i64(&mut self) -> Result<i64, String> {
        let range = self.take(8)?;
        let mut bytes = [0; 8];
        bytes.copy_from_slice(&self.frame[range]);
        Ok(i64::from_le_bytes(bytes))
    }

    fn uuid(&mut self) -> Result<Uuid, String> {
        let range = self.take(ID_BYTES)?;
        Uuid::from_slice(&self.frame[range]).map_err(|error| error.to_string())
    }

    fn document_id(&mut self) -> Result<DocumentId, String> {
        self.uuid().map(DocumentId::from)
    }

    fn read_len(&mut self) -> Result<usize, String> {
        usize::try_from(self.u32()?).map_err(|error| error.to_string())
    }

    fn bytes(&mut self) -> Result<Bytes, String> {
        let len = self.read_len()?;
        let range = self.take(len)?;
        Ok(self.frame.slice(range))
    }

    fn str(&mut self) -> Result<&str, String> {
        let len = self.read_len()?;
        let range = self.take(len)?;
        std::str::from_utf8(&self.frame[range]).map_err(|error| error.to_string())
    }

    fn string(&mut self) -> Result<String, String> {
        self.str().map(ToOwned::to_owned)
    }

    fn json<T: serde::de::DeserializeOwned>(&mut self) -> Result<T, String> {
        serde_json::from_str(self.str()?).map_err(|error| error.to_string())
    }

    #[cfg(test)]
    fn opt<T>(
        &mut self,
        read: impl FnOnce(&mut Self) -> Result<T, String>,
    ) -> Result<Option<T>, String> {
        match self.u8()? {
            0 => Ok(None),
            1 => read(self).map(Some),
            other => Err(format!("{other} is not an option tag")),
        }
    }

    fn strings(&mut self) -> Result<Vec<String>, String> {
        let count = self.read_len()?;
        // The count comes from the browser: grow with what is actually read.
        let mut values = Vec::new();
        for _ in 0..count {
            values.push(self.string()?);
        }
        Ok(values)
    }

    fn mode(&mut self) -> Result<WsSubscriptionMode, String> {
        match self.u8()? {
            MODE_STREAM => Ok(WsSubscriptionMode::Stream),
            MODE_DOCUMENT => Ok(WsSubscriptionMode::Document),
            MODE_SECTIONS => Ok(WsSubscriptionMode::Sections {
                sections: self.strings()?,
            }),
            other => Err(format!("unknown subscription mode {other}")),
        }
    }

    fn client_item(&mut self) -> Result<ClientItem, String> {
        let tag = self.u8()?;
        let document_id = self.document_id()?;
        let message = match tag {
            client_tag::UPDATE => {
                return Ok(ClientItem::Update {
                    document_id,
                    payload: self.bytes()?,
                });
            }
            client_tag::AWARENESS => WsClientMessage::Awareness {
                document_id,
                update: self.bytes()?,
            },
            client_tag::SUBSCRIBE => WsClientMessage::Subscribe {
                document_id,
                mode: self.mode()?,
            },
            client_tag::UNSUBSCRIBE => WsClientMessage::Unsubscribe {
                document_id,
                mode: self.mode()?,
            },
            client_tag::AWARENESS_REQUEST => WsClientMessage::AwarenessRequest { document_id },
            client_tag::GET_SECTION => WsClientMessage::GetSection {
                document_id,
                section: self.string()?,
            },
            client_tag::SET_SECTION => WsClientMessage::SetSection {
                document_id,
                operation: SetSection {
                    section: self.string()?,
                    value: self.json()?,
                },
            },
            client_tag::DEFINE_SHAPE => WsClientMessage::DefineShape {
                document_id,
                name: self.string()?,
                sections: self.json()?,
            },
            other => return Err(format!("unknown message tag {other}")),
        };
        Ok(ClientItem::Message(message))
    }
}

/// Why the server did not store a binary update, as the client is told in
/// `update_rejected` (FR-COLLAB-018).
#[derive(Debug, PartialEq, Eq)]
pub(super) struct UpdateRefusal {
    pub(super) message: String,
    /// False only when the server will never store the update as sent.
    pub(super) retry: bool,
}

impl UpdateRefusal {
    /// A refusal of the update itself: sending it again cannot succeed.
    pub(super) fn of_update(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            retry: false,
        }
    }

    /// A refusal that says nothing about the update: it may be stored when
    /// sent again.
    pub(super) fn for_now(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            retry: true,
        }
    }

    /// A failed access check or store. An error the caller caused (the
    /// document is gone or in the trash, the update cannot be applied) is
    /// final; any other is logged, shown as a generic message, and may be
    /// retried.
    pub(super) fn from_error(error: HandlerError) -> Self {
        let retry = matches!(&error, HandlerError::Repository(error) if !error.is_caller_error());
        Self {
            message: error.into_client_message(),
            retry,
        }
    }

    fn over_limit() -> Self {
        Self::of_update(format!(
            "Yrs update exceeds the {} MiB transfer limit",
            MAX_WS_UPDATE_SIZE / (1024 * 1024)
        ))
    }
}

/// True when the client sends no further chunk of this update after this
/// one: an unchunked update, the last chunk of a transfer, or a chunk whose
/// header announces no later chunk. A refused update is answered on this
/// message, so a chunked transfer gets one answer, not one per chunk.
pub(super) fn ends_update(payload: &[u8]) -> bool {
    let Some(chunk) = payload.strip_prefix(WS_CHUNK_MAGIC.as_slice()) else {
        return true;
    };
    ChunkHeader::split(chunk)
        .is_none_or(|(header, _)| header.index.saturating_add(1) >= header.chunk_count)
}

#[derive(Default)]
pub(super) struct UpdateAssembler {
    pending: Option<PendingUpdate>,
}

/// The bytes one connection may hold of chunked transfers in progress, over
/// all its documents: one transfer at the size limit. Chunks are collected
/// whether or not the update will be stored, so that its answer can name it
/// (FR-COLLAB-018); this keeps a connection from holding more than that.
pub(super) const MAX_WS_BUFFERED: usize = MAX_WS_UPDATE_SIZE;

struct PendingUpdate {
    id: DocumentId,
    next_chunk: u32,
    chunk_count: u32,
    total_len: usize,
    bytes: Vec<u8>,
}

impl UpdateAssembler {
    /// The bytes of the transfer in progress, if any.
    pub(super) fn buffered(&self) -> usize {
        self.pending
            .as_ref()
            .map_or(0, |pending| pending.bytes.len())
    }

    /// Adds an `update` message's payload. `Ok(None)` while a chunked
    /// transfer awaits more chunks. An error ends the transfer; it is final
    /// only when the update is over the size limit, since every other break
    /// says nothing about the update itself.
    pub(super) fn push(&mut self, payload: &[u8]) -> Result<Option<Vec<u8>>, UpdateRefusal> {
        let result = self.push_chunk(payload);
        if result.is_err() {
            self.pending = None;
        }
        result
    }

    pub(super) fn push_chunk(&mut self, payload: &[u8]) -> Result<Option<Vec<u8>>, UpdateRefusal> {
        let Some(chunk) = payload.strip_prefix(WS_CHUNK_MAGIC.as_slice()) else {
            if self.pending.is_some() {
                return Err(UpdateRefusal::for_now(
                    "Received an unchunked update during a chunked transfer",
                ));
            }
            return Ok(Some(payload.to_vec()));
        };
        let Some((header, payload)) = ChunkHeader::split(chunk) else {
            return Err(UpdateRefusal::for_now("Incomplete Yrs chunk header"));
        };
        let ChunkHeader {
            id,
            index,
            chunk_count,
            total_len,
        } = header;
        // Checked before the rest of the header, so every chunk of an
        // oversized transfer, the last one included, reports the limit.
        let total_len = usize::try_from(total_len)
            .ok()
            .filter(|total_len| *total_len <= MAX_WS_UPDATE_SIZE)
            .ok_or_else(UpdateRefusal::over_limit)?;
        if total_len == 0
            || chunk_count == 0
            || index >= chunk_count
            || chunk_count as usize != total_len.div_ceil(WS_CHUNK_SIZE)
        {
            return Err(UpdateRefusal::for_now("Invalid Yrs chunk metadata"));
        }
        let expected_len = if index + 1 < chunk_count {
            WS_CHUNK_SIZE
        } else {
            total_len - WS_CHUNK_SIZE * (chunk_count as usize - 1)
        };
        if payload.len() != expected_len {
            return Err(UpdateRefusal::for_now("Invalid Yrs chunk size"));
        }

        // The transfer is taken out while this chunk is added and put back
        // only if more chunks follow, so an error leaves no partial transfer.
        let mut pending = if let Some(pending) = self.pending.take() {
            pending
        } else {
            if index != 0 {
                return Err(UpdateRefusal::for_now(
                    "Yrs transfer did not start with the first chunk",
                ));
            }
            // The buffer grows with the chunks that arrive. Reserving the
            // announced length here would let a first chunk claim the whole
            // transfer limit without sending it.
            PendingUpdate {
                id,
                next_chunk: 0,
                chunk_count,
                total_len,
                bytes: Vec::new(),
            }
        };
        if pending.id != id || pending.next_chunk != index || pending.chunk_count != chunk_count {
            return Err(UpdateRefusal::for_now("Yrs chunks arrived out of order"));
        }
        pending.bytes.try_reserve(payload.len()).map_err(|error| {
            UpdateRefusal::for_now(format!("Cannot allocate Yrs update buffer: {error}"))
        })?;
        pending.bytes.extend_from_slice(payload);
        pending.next_chunk += 1;
        if pending.next_chunk < pending.chunk_count {
            self.pending = Some(pending);
            return Ok(None);
        }
        if pending.bytes.len() != pending.total_len {
            return Err(UpdateRefusal::for_now(
                "Yrs transfer length did not match its header",
            ));
        }
        Ok(Some(pending.bytes))
    }
}

/// Adds an `update` message's payload to its document's transfer on one
/// connection (FR-COLLAB-018). `Ok(None)` while a chunked transfer awaits
/// more chunks. A document has an entry only while a chunked transfer of it
/// is in progress, so messages naming any number of documents leave nothing
/// behind; and the bytes held of transfers in progress stay within
/// `MAX_WS_BUFFERED`.
pub(super) fn assemble_update(
    assemblers: &mut HashMap<DocumentId, UpdateAssembler>,
    document_id: DocumentId,
    payload: &[u8],
) -> Result<Option<Vec<u8>>, UpdateRefusal> {
    let buffered: usize = assemblers.values().map(UpdateAssembler::buffered).sum();
    if buffered.saturating_add(payload.len()) > MAX_WS_BUFFERED {
        assemblers.remove(&document_id);
        return Err(UpdateRefusal::for_now(
            "Too many updates in transfer at once",
        ));
    }
    let mut assembler = assemblers.remove(&document_id).unwrap_or_default();
    let result = assembler.push(payload);
    if matches!(result, Ok(None)) {
        assemblers.insert(document_id, assembler);
    }
    result
}

/// The fields of a chunk between the magic and the payload: transfer id,
/// chunk index, chunk count, and total length, big-endian.
struct ChunkHeader {
    id: DocumentId,
    index: u32,
    chunk_count: u32,
    total_len: u64,
}

impl ChunkHeader {
    /// Splits the bytes after the magic into the header and the payload.
    /// `None` when they are too short to hold a header.
    fn split(chunk: &[u8]) -> Option<(Self, &[u8])> {
        let (id, rest) = chunk.split_first_chunk::<16>()?;
        let (index, rest) = rest.split_first_chunk::<4>()?;
        let (chunk_count, rest) = rest.split_first_chunk::<4>()?;
        let (total_len, payload) = rest.split_first_chunk::<8>()?;
        Some((
            Self {
                id: DocumentId::from(Uuid::from_bytes(*id)),
                index: u32::from_be_bytes(*index),
                chunk_count: u32::from_be_bytes(*chunk_count),
                total_len: u64::from_be_bytes(*total_len),
            },
            payload,
        ))
    }
}

/// Sends one frame.
pub(super) async fn send_frame(socket: &mut WebSocket, frame: Bytes) -> Result<(), String> {
    socket
        .send(Message::Binary(frame))
        .await
        .map_err(|error| error.to_string())
}

/// Sends frames in order and flushes once, after the last.
pub(super) async fn send_frames(
    socket: &mut WebSocket,
    frames: impl IntoIterator<Item = Bytes>,
) -> Result<(), String> {
    for frame in frames {
        socket
            .feed(Message::Binary(frame))
            .await
            .map_err(|error| error.to_string())?;
    }
    socket.flush().await.map_err(|error| error.to_string())
}

pub(super) async fn send_ws_message(
    socket: &mut WebSocket,
    message: &WsServerMessage,
) -> Result<(), String> {
    let mut writer = FrameWriter::new();
    writer.message(message)?;
    send_frame(socket, writer.finish()).await
}

pub(super) async fn send_error(
    socket: &mut WebSocket,
    document_id: Option<DocumentId>,
    message: String,
) -> Result<(), String> {
    send_ws_message(
        socket,
        &WsServerMessage::Error {
            document_id,
            message,
        },
    )
    .await
}

pub(super) async fn send_update_rejected(
    socket: &mut WebSocket,
    document_id: DocumentId,
    update_id: Option<String>,
    UpdateRefusal { message, retry }: UpdateRefusal,
) -> Result<(), String> {
    send_ws_message(
        socket,
        &WsServerMessage::UpdateRejected {
            document_id,
            update_id,
            message,
            retry,
        },
    )
    .await
}

#[cfg(test)]
pub(super) mod testing {
    //! The browser's side of the codec, for tests that speak to the server
    //! as the browser does.

    use super::{
        ClientItem, FrameWriter, MODE_DOCUMENT, MODE_SECTIONS, MODE_STREAM, Reader,
        WsClientMessage, WsServerMessage, WsSubscriptionMode, client_tag, server_tag,
    };
    use crate::auth::AccessRelation;
    use crate::ports::repository::{DocumentId, ObjectId, SubjectId, UserId};
    use bytes::Bytes;

    /// A message read from the server.
    #[derive(Clone, Debug, PartialEq)]
    pub(in crate::controller) enum ServerItem {
        Update {
            document_id: DocumentId,
            payload: Bytes,
        },
        Awareness {
            document_id: DocumentId,
            update: Bytes,
        },
        Message(WsServerMessage),
    }

    fn scope(code: u8) -> Result<&'static str, String> {
        match code {
            MODE_STREAM => Ok("stream"),
            MODE_DOCUMENT => Ok("document"),
            MODE_SECTIONS => Ok("sections"),
            other => Err(format!("unknown scope {other}")),
        }
    }

    /// Every message of a frame from the server.
    pub(in crate::controller) fn decode_server_frame(
        frame: &Bytes,
    ) -> Result<Vec<ServerItem>, String> {
        let mut reader = Reader { frame, at: 0 };
        let mut items = Vec::new();
        while reader.at < frame.len() {
            items.push(reader.server_item()?);
        }
        Ok(items)
    }

    impl Reader<'_> {
        fn server_item(&mut self) -> Result<ServerItem, String> {
            let tag = self.u8()?;
            if tag == server_tag::ACCESS_CHANGED {
                let count = self.read_len()?;
                let mut relations = Vec::new();
                for _ in 0..count {
                    relations.push(AccessRelation {
                        subject_id: SubjectId::parse(self.str()?)?,
                        object_type: self.string()?,
                        object_id: ObjectId::parse(self.string()?),
                        relation: self.string()?,
                    });
                }
                return Ok(ServerItem::Message(WsServerMessage::AccessChanged {
                    relations,
                }));
            }
            if tag == server_tag::ERROR {
                let document_id = self.opt(Self::document_id)?;
                let message = self.string()?;
                return Ok(ServerItem::Message(WsServerMessage::Error {
                    document_id,
                    message,
                }));
            }
            let document_id = self.document_id()?;
            let message = match tag {
                server_tag::UPDATE => {
                    return Ok(ServerItem::Update {
                        document_id,
                        payload: self.bytes()?,
                    });
                }
                server_tag::AWARENESS => {
                    return Ok(ServerItem::Awareness {
                        document_id,
                        update: self.bytes()?,
                    });
                }
                server_tag::SUBSCRIBED => WsServerMessage::Subscribed {
                    document_id,
                    scope: scope(self.u8()?)?,
                    last_event_id: self.i64()?,
                    sections: self.opt(Self::strings)?,
                },
                server_tag::DOCUMENT_EVENT => WsServerMessage::DocumentEvent {
                    document_id,
                    id: self.i64()?,
                    actor_id: self.opt(|reader| reader.uuid().map(UserId::from))?,
                    created_at: self.opt(Self::string)?,
                    resync: self.bool()?,
                },
                server_tag::SECTION_EVENT => {
                    let id = self.i64()?;
                    let section = self.string()?;
                    let value = self.opt(Self::json)?;
                    WsServerMessage::SectionEvent {
                        document_id,
                        id,
                        section,
                        present: value.is_some(),
                        value,
                    }
                }
                server_tag::SECTION => {
                    let section = self.string()?;
                    let value = self.opt(Self::json)?;
                    WsServerMessage::Section {
                        document_id,
                        section,
                        present: value.is_some(),
                        value,
                    }
                }
                server_tag::UPDATE_ACK => WsServerMessage::UpdateAck {
                    document_id,
                    update_id: self.string()?,
                    id: self.i64()?,
                },
                server_tag::UPDATE_REJECTED => WsServerMessage::UpdateRejected {
                    document_id,
                    update_id: self.opt(Self::string)?,
                    message: self.string()?,
                    retry: self.bool()?,
                },
                server_tag::AWARENESS_REQUEST => WsServerMessage::AwarenessRequest { document_id },
                other => return Err(format!("unknown server tag {other}")),
            };
            Ok(ServerItem::Message(message))
        }
    }

    impl FrameWriter {
        fn put_mode(&mut self, mode: &WsSubscriptionMode) -> Result<(), String> {
            match mode {
                WsSubscriptionMode::Stream => self.put_u8(MODE_STREAM),
                WsSubscriptionMode::Document => self.put_u8(MODE_DOCUMENT),
                WsSubscriptionMode::Sections { sections } => {
                    self.put_u8(MODE_SECTIONS);
                    self.put_strs(sections)?;
                }
            }
            Ok(())
        }

        /// A message as the browser encodes it.
        pub(in crate::controller) fn client_item(
            &mut self,
            item: &ClientItem,
        ) -> Result<(), String> {
            let message = match item {
                ClientItem::Update {
                    document_id,
                    payload,
                } => {
                    self.put_u8(client_tag::UPDATE);
                    self.put_id(document_id);
                    return self.put_bytes(payload);
                }
                ClientItem::Message(message) => message,
            };
            match message {
                WsClientMessage::Subscribe { document_id, mode } => {
                    self.put_u8(client_tag::SUBSCRIBE);
                    self.put_id(document_id);
                    self.put_mode(mode)
                }
                WsClientMessage::Unsubscribe { document_id, mode } => {
                    self.put_u8(client_tag::UNSUBSCRIBE);
                    self.put_id(document_id);
                    self.put_mode(mode)
                }
                WsClientMessage::DefineShape {
                    document_id,
                    name,
                    sections,
                } => {
                    self.put_u8(client_tag::DEFINE_SHAPE);
                    self.put_id(document_id);
                    self.put_str(name)?;
                    self.put_json(sections)
                }
                WsClientMessage::SetSection {
                    document_id,
                    operation,
                } => {
                    self.put_u8(client_tag::SET_SECTION);
                    self.put_id(document_id);
                    self.put_str(&operation.section)?;
                    self.put_json(&operation.value)
                }
                WsClientMessage::GetSection {
                    document_id,
                    section,
                } => {
                    self.put_u8(client_tag::GET_SECTION);
                    self.put_id(document_id);
                    self.put_str(section)
                }
                WsClientMessage::Awareness {
                    document_id,
                    update,
                } => {
                    self.put_u8(client_tag::AWARENESS);
                    self.put_id(document_id);
                    self.put_bytes(update)
                }
                WsClientMessage::AwarenessRequest { document_id } => {
                    self.put_u8(client_tag::AWARENESS_REQUEST);
                    self.put_id(document_id);
                    Ok(())
                }
            }
        }
    }

    /// One browser message in a frame of its own.
    pub(in crate::controller) fn client_frame(item: &ClientItem) -> Bytes {
        let mut writer = FrameWriter::new();
        writer.client_item(item).unwrap();
        writer.finish()
    }
}

#[cfg(test)]
mod tests {
    use super::testing::{ServerItem, client_frame, decode_server_frame};
    use super::*;
    use crate::auth::AccessRelation;
    use crate::ports::repository::{ObjectId, SubjectId};
    use base64::{Engine, engine::general_purpose::STANDARD as BASE64};
    use serde_json::json;
    use std::path::PathBuf;

    const DOCUMENT: &str = "019ad6c1-4f3e-7a10-9b2c-5d1e8f7a6b40";
    const ACTOR: &str = "019ad6c1-0000-7000-8000-0000000000aa";

    fn hex(bytes: &[u8]) -> String {
        bytes.iter().fold(String::new(), |mut text, byte| {
            use std::fmt::Write as _;
            let _ = write!(text, "{byte:02x}");
            text
        })
    }

    fn document() -> DocumentId {
        DocumentId::parse(DOCUMENT).unwrap()
    }

    /// How a vector shows a message from the server: the serde shape, with
    /// update and awareness bytes in base64.
    fn server_json(item: &ServerItem) -> Value {
        match item {
            ServerItem::Update {
                document_id,
                payload,
            } => {
                json!({ "type": "update", "document_id": document_id, "payload": BASE64.encode(payload) })
            }
            ServerItem::Awareness {
                document_id,
                update,
            } => {
                json!({ "type": "awareness", "document_id": document_id, "update": BASE64.encode(update) })
            }
            ServerItem::Message(message) => serde_json::to_value(message).unwrap(),
        }
    }

    fn server_vectors() -> Vec<(&'static str, Vec<ServerItem>)> {
        let document_id = document();
        let message = |message| ServerItem::Message(message);
        vec![
            (
                "update",
                vec![ServerItem::Update {
                    document_id,
                    payload: Bytes::from_static(&[1, 2, 3, 250]),
                }],
            ),
            (
                "awareness",
                vec![ServerItem::Awareness {
                    document_id,
                    update: Bytes::from_static(&[1, 170, 9, 4, 110, 117, 108, 108]),
                }],
            ),
            (
                "subscribed_stream_with_state",
                vec![
                    message(WsServerMessage::Subscribed {
                        document_id,
                        scope: "stream",
                        last_event_id: 48_213,
                        sections: None,
                    }),
                    ServerItem::Update {
                        document_id,
                        payload: Bytes::from_static(&[0, 0]),
                    },
                ],
            ),
            (
                "subscribed_sections",
                vec![message(WsServerMessage::Subscribed {
                    document_id,
                    scope: "sections",
                    last_event_id: 0,
                    sections: Some(vec!["properties".into(), "checked".into()]),
                })],
            ),
            (
                "document_event",
                vec![message(WsServerMessage::DocumentEvent {
                    document_id,
                    id: 9_007_199_254_740_991,
                    actor_id: Some(UserId::parse(ACTOR).unwrap()),
                    created_at: Some("2026-12-03T10:15:42.123456+00:00".into()),
                    resync: false,
                })],
            ),
            (
                "document_event_resync",
                vec![message(WsServerMessage::DocumentEvent {
                    document_id,
                    id: 7,
                    actor_id: None,
                    created_at: None,
                    resync: true,
                })],
            ),
            (
                "section_event",
                vec![message(WsServerMessage::SectionEvent {
                    document_id,
                    id: 48_215,
                    section: "properties".into(),
                    present: true,
                    value: Some(json!({ "title": "Café ☕", "done": true, "n": -1.5 })),
                })],
            ),
            (
                "section_event_absent",
                vec![message(WsServerMessage::SectionEvent {
                    document_id,
                    id: 48_216,
                    section: "checked".into(),
                    present: false,
                    value: None,
                })],
            ),
            (
                "section",
                vec![message(WsServerMessage::Section {
                    document_id,
                    section: "checked".into(),
                    present: true,
                    value: Some(json!(null)),
                })],
            ),
            (
                "update_ack",
                vec![message(WsServerMessage::UpdateAck {
                    document_id,
                    update_id: "1234567890:812-845".into(),
                    id: 48_213,
                })],
            ),
            (
                "update_rejected",
                vec![message(WsServerMessage::UpdateRejected {
                    document_id,
                    update_id: Some("h:0123456789abcdef".into()),
                    message: "Forbidden".into(),
                    retry: false,
                })],
            ),
            (
                "update_rejected_without_id",
                vec![message(WsServerMessage::UpdateRejected {
                    document_id,
                    update_id: None,
                    message: "Invalid Yrs chunk size".into(),
                    retry: true,
                })],
            ),
            (
                "awareness_request",
                vec![message(WsServerMessage::AwarenessRequest { document_id })],
            ),
            (
                "access_changed",
                vec![message(WsServerMessage::AccessChanged {
                    relations: vec![
                        AccessRelation {
                            subject_id: SubjectId::user(UserId::parse(ACTOR).unwrap()),
                            object_type: "document".into(),
                            object_id: ObjectId::parse(DOCUMENT),
                            relation: "editor".into(),
                        },
                        AccessRelation {
                            subject_id: SubjectId::parse("role:member").unwrap(),
                            object_type: "folder".into(),
                            object_id: ObjectId::parse("workspace"),
                            relation: "viewer".into(),
                        },
                    ],
                })],
            ),
            (
                "access_changed_empty",
                vec![message(WsServerMessage::AccessChanged {
                    relations: Vec::new(),
                })],
            ),
            (
                "error",
                vec![message(WsServerMessage::Error {
                    document_id: Some(document_id),
                    message: "Document not found".into(),
                })],
            ),
            (
                "error_without_document",
                vec![message(WsServerMessage::Error {
                    document_id: None,
                    message: "Invalid message: the message ends early".into(),
                })],
            ),
        ]
    }

    /// Browser messages as the browser's code builds them; the serde shape
    /// with awareness and update bytes in base64.
    fn client_vectors() -> Vec<(&'static str, Value)> {
        vec![
            (
                "update",
                json!({ "type": "update", "document_id": DOCUMENT, "payload": "AQID+g==" }),
            ),
            (
                "awareness",
                json!({ "type": "awareness", "document_id": DOCUMENT, "update": "AaoJBG51bGw=" }),
            ),
            (
                "subscribe_stream",
                json!({ "type": "subscribe", "document_id": DOCUMENT, "mode": { "kind": "stream" } }),
            ),
            (
                "subscribe_document",
                json!({ "type": "subscribe", "document_id": DOCUMENT, "mode": { "kind": "document" } }),
            ),
            (
                "subscribe_sections",
                json!({ "type": "subscribe", "document_id": DOCUMENT, "mode": { "kind": "sections", "sections": ["properties", "checked"] } }),
            ),
            (
                "unsubscribe_sections",
                json!({ "type": "unsubscribe", "document_id": DOCUMENT, "mode": { "kind": "sections", "sections": ["Ünïcode"] } }),
            ),
            (
                "awareness_request",
                json!({ "type": "awareness_request", "document_id": DOCUMENT }),
            ),
            (
                "get_section",
                json!({ "type": "get_section", "document_id": DOCUMENT, "section": "checked" }),
            ),
            (
                "set_section",
                json!({ "type": "set_section", "document_id": DOCUMENT, "operation": { "section": "properties", "value": { "title": "Café ☕", "done": false } } }),
            ),
            (
                "define_shape",
                json!({ "type": "define_shape", "document_id": DOCUMENT, "name": "task", "sections": { "checked": "boolean" } }),
            ),
        ]
    }

    fn client_item(value: &Value) -> ClientItem {
        if value["type"] == json!("update") {
            return ClientItem::Update {
                document_id: document(),
                payload: BASE64
                    .decode(value["payload"].as_str().unwrap())
                    .unwrap()
                    .into(),
            };
        }
        ClientItem::Message(serde_json::from_value(value.clone()).unwrap())
    }

    fn vectors() -> Value {
        let server = server_vectors()
            .into_iter()
            .map(|(name, items)| {
                let mut writer = FrameWriter::new();
                for item in &items {
                    match item {
                        ServerItem::Update {
                            document_id,
                            payload,
                        } => writer.update(*document_id, payload).unwrap(),
                        ServerItem::Awareness {
                            document_id,
                            update,
                        } => writer.awareness(*document_id, update).unwrap(),
                        ServerItem::Message(message) => writer.message(message).unwrap(),
                    }
                }
                let frame = writer.finish();
                // The tests' decoder reads back what was written.
                assert_eq!(decode_server_frame(&frame).unwrap(), items, "{name}");
                json!({
                    "name": name,
                    "hex": hex(&frame),
                    "messages": items.iter().map(server_json).collect::<Vec<_>>(),
                })
            })
            .collect::<Vec<_>>();
        let client = client_vectors()
            .into_iter()
            .map(|(name, message)| {
                let item = client_item(&message);
                let frame = client_frame(&item);
                // The server reads back what the browser wrote.
                let read = client_messages(frame.clone())
                    .map(|item| item.unwrap().0)
                    .collect::<Vec<_>>();
                assert_eq!(read, vec![item], "{name}");
                json!({ "name": name, "hex": hex(&frame), "message": message })
            })
            .collect::<Vec<_>>();
        json!({ "version": WIRE_VERSION, "server": server, "client": client })
    }

    // FR-WS-004, FR-WS-006, NFR-WS-001
    #[test]
    fn wire_vectors_match_the_shared_file() {
        let path =
            PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("web/src/lib/api/wire.vectors.json");
        let generated = vectors();
        let committed = std::fs::read_to_string(&path)
            .ok()
            .and_then(|text| serde_json::from_str::<Value>(&text).ok());
        if std::env::var_os("UPDATE_WIRE_VECTORS").is_some() {
            if let Some(committed) = &committed {
                assert!(
                    committed == &generated || committed["version"] != json!(WIRE_VERSION),
                    "the wire layout changed: raise WIRE_VERSION in ws_protocol.rs and wire.ts first"
                );
            }
            let text = serde_json::to_string_pretty(&generated).unwrap();
            std::fs::write(&path, text + "\n").unwrap();
            return;
        }
        assert_eq!(
            committed.as_ref(),
            Some(&generated),
            "{} is out of date; regenerate it with UPDATE_WIRE_VECTORS=1",
            path.display()
        );
    }

    // FR-WS-005
    #[test]
    fn a_frame_is_read_until_its_first_unreadable_message() {
        let document_id = document();
        let request = client_frame(&ClientItem::Message(WsClientMessage::AwarenessRequest {
            document_id,
        }));
        // A message with an unknown tag between two readable ones: the one
        // after it is not read.
        let mut frame = request.to_vec();
        frame.push(99);
        frame.extend_from_slice(document_id.as_bytes());
        frame.extend_from_slice(&request);
        let read = client_messages(Bytes::from(frame)).collect::<Vec<_>>();
        assert_eq!(read.len(), 2);
        assert!(matches!(
            &read[0],
            Ok((
                ClientItem::Message(WsClientMessage::AwarenessRequest { .. }),
                17
            ))
        ));
        assert!(read[1].is_err());

        // An update that announces more bytes than the frame holds, a
        // reserved tag, and a message cut short.
        let mut overrun = vec![client_tag::UPDATE];
        overrun.extend_from_slice(document_id.as_bytes());
        overrun.extend_from_slice(&10u32.to_le_bytes());
        overrun.extend_from_slice(&[1, 2]);
        let mut reserved = vec![0];
        reserved.extend_from_slice(document_id.as_bytes());
        for frame in [overrun, reserved, request[..9].to_vec()] {
            let read = client_messages(Bytes::from(frame)).collect::<Vec<_>>();
            assert!(matches!(read.as_slice(), [Err(_)]), "{read:?}");
        }
    }

    // FR-WS-007, FR-WS-008
    #[test]
    fn an_update_over_one_chunk_starts_in_the_head_frame() {
        let document_id = document();
        let update = vec![7u8; WS_CHUNK_SIZE * 2 + 3];
        let mut head = FrameWriter::new();
        head.message(&WsServerMessage::AwarenessRequest { document_id })
            .unwrap();
        let frames = frames_with_update(head, document_id, &update).unwrap();
        assert_eq!(frames.len(), 3);
        let first = decode_server_frame(&frames[0]).unwrap();
        assert_eq!(first.len(), 2);
        assert!(matches!(first[0], ServerItem::Message(_)));
        let mut assembler = UpdateAssembler::default();
        let mut whole = None;
        for frame in &frames {
            let items = decode_server_frame(frame).unwrap();
            let Some(ServerItem::Update { payload, .. }) = items.last() else {
                panic!("each frame ends with a chunk");
            };
            whole = assembler.push(payload).unwrap();
        }
        assert_eq!(whole, Some(update));

        let small = frames_with_update(FrameWriter::new(), document_id, &[1, 2, 3]).unwrap();
        assert_eq!(
            decode_server_frame(&small[0]).unwrap(),
            vec![ServerItem::Update {
                document_id,
                payload: Bytes::from_static(&[1, 2, 3]),
            }]
        );
    }
}
