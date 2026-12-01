//! The WebSocket wire format: JSON messages, and binary frames that carry
//! Yrs updates, chunked when they are large.

use crate::{
    crdt::{SectionType, SetSection},
    ports::repository::{DocumentId, DocumentSectionChange},
};
use axum::extract::ws::{Message, WebSocket};
use serde_json::Value;
use std::collections::HashMap;
use uuid::Uuid;

pub(super) const WS_CHUNK_SIZE: usize = 256 * 1024;

pub(super) const WS_CHUNK_HEADER_SIZE: usize = 40;

const MAX_WS_UPDATE_SIZE: usize = 256 * 1024 * 1024;

pub(super) const WS_CHUNK_MAGIC: &[u8; 8] = b"YRSCHNK1";

#[derive(serde::Deserialize)]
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
        #[serde(default)]
        document_id: Option<DocumentId>,
        name: String,
        sections: HashMap<String, SectionType>,
    },
    SetSection {
        #[serde(default)]
        document_id: Option<DocumentId>,
        operation: SetSection,
    },
    GetSection {
        #[serde(default)]
        document_id: Option<DocumentId>,
        section: String,
    },
    Awareness {
        #[serde(default)]
        document_id: Option<DocumentId>,
        update: String,
    },
    AwarenessRequest {
        #[serde(default)]
        document_id: Option<DocumentId>,
    },
}

impl WsClientMessage {
    pub(super) fn document_id(&self) -> Option<DocumentId> {
        match self {
            Self::Subscribe { document_id, .. } | Self::Unsubscribe { document_id, .. } => {
                Some(*document_id)
            }
            Self::DefineShape { document_id, .. }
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

#[derive(Clone, serde::Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub(super) enum WsServerMessage {
    Section {
        document_id: DocumentId,
        section: String,
        present: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        value: Option<Value>,
    },
    Subscribed {
        document_id: DocumentId,
        scope: String,
        last_event_id: i64,
        #[serde(skip_serializing_if = "Option::is_none")]
        sections: Option<Vec<String>>,
    },
    DocumentEvent {
        document_id: DocumentId,
        id: i64,
        #[serde(skip_serializing_if = "Option::is_none")]
        actor_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        created_at: Option<String>,
        resync: bool,
    },
    SectionEvent {
        document_id: DocumentId,
        id: i64,
        section: String,
        present: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        value: Option<Value>,
    },
    UpdateAck {
        document_id: DocumentId,
        id: i64,
    },
    Awareness {
        document_id: DocumentId,
        update: String,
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

pub(super) const DOCUMENT_ID_BYTES: usize = 16;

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

pub(super) async fn send_doc_update(
    socket: &mut WebSocket,
    document_id: DocumentId,
    update: &[u8],
) -> Result<(), String> {
    if update.len() > MAX_WS_UPDATE_SIZE {
        return Err(format!(
            "Yrs update exceeds the {} MiB transfer limit",
            MAX_WS_UPDATE_SIZE / (1024 * 1024)
        ));
    }
    if update.len() <= WS_CHUNK_SIZE {
        let mut frame = Vec::with_capacity(DOCUMENT_ID_BYTES + update.len());
        frame.extend_from_slice(document_id.as_bytes());
        frame.extend_from_slice(update);
        return socket
            .send(Message::Binary(frame.into()))
            .await
            .map_err(|error| error.to_string());
    }

    let transfer_id = Uuid::now_v7();
    let chunks = update.len().div_ceil(WS_CHUNK_SIZE);
    let chunk_count = u32::try_from(chunks).map_err(|error| error.to_string())?;
    let total_len = u64::try_from(update.len()).map_err(|error| error.to_string())?;
    for (index, chunk) in update.chunks(WS_CHUNK_SIZE).enumerate() {
        let mut frame = Vec::with_capacity(DOCUMENT_ID_BYTES + WS_CHUNK_HEADER_SIZE + chunk.len());
        frame.extend_from_slice(document_id.as_bytes());
        frame.extend_from_slice(WS_CHUNK_MAGIC);
        frame.extend_from_slice(transfer_id.as_bytes());
        frame.extend_from_slice(
            &u32::try_from(index)
                .map_err(|error| error.to_string())?
                .to_be_bytes(),
        );
        frame.extend_from_slice(&chunk_count.to_be_bytes());
        frame.extend_from_slice(&total_len.to_be_bytes());
        frame.extend_from_slice(chunk);
        socket
            .send(Message::Binary(frame.into()))
            .await
            .map_err(|error| error.to_string())?;
    }
    Ok(())
}

#[derive(Default)]
pub(super) struct UpdateAssembler {
    pending: Option<PendingUpdate>,
}

struct PendingUpdate {
    id: DocumentId,
    next_chunk: u32,
    chunk_count: u32,
    total_len: usize,
    bytes: Vec<u8>,
}

impl UpdateAssembler {
    pub(super) fn push(&mut self, frame: &[u8]) -> Result<Option<Vec<u8>>, String> {
        let result = self.push_chunk(frame);
        if result.is_err() {
            self.pending = None;
        }
        result
    }

    pub(super) fn push_chunk(&mut self, frame: &[u8]) -> Result<Option<Vec<u8>>, String> {
        let Some(chunk) = frame.strip_prefix(WS_CHUNK_MAGIC.as_slice()) else {
            if self.pending.is_some() {
                return Err("Received an unchunked update during a chunked transfer".to_string());
            }
            return Ok(Some(frame.to_vec()));
        };
        let Some((header, payload)) = ChunkHeader::split(chunk) else {
            return Err("Incomplete Yrs chunk header".to_string());
        };
        let ChunkHeader {
            id,
            index,
            chunk_count,
            total_len,
        } = header;
        let total_len = usize::try_from(total_len).map_err(|error| error.to_string())?;
        if total_len == 0
            || total_len > MAX_WS_UPDATE_SIZE
            || chunk_count == 0
            || index >= chunk_count
            || chunk_count as usize != total_len.div_ceil(WS_CHUNK_SIZE)
        {
            return Err("Invalid Yrs chunk metadata".to_string());
        }
        let expected_len = if index + 1 < chunk_count {
            WS_CHUNK_SIZE
        } else {
            total_len - WS_CHUNK_SIZE * (chunk_count as usize - 1)
        };
        if payload.len() != expected_len {
            return Err("Invalid Yrs chunk size".to_string());
        }

        // The transfer is taken out while this chunk is added and put back
        // only if more chunks follow, so an error leaves no partial transfer.
        let mut pending = if let Some(pending) = self.pending.take() {
            pending
        } else {
            if index != 0 {
                return Err("Yrs transfer did not start with the first chunk".to_string());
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
            return Err("Yrs chunks arrived out of order".to_string());
        }
        pending
            .bytes
            .try_reserve(payload.len())
            .map_err(|error| format!("Cannot allocate Yrs update buffer: {error}"))?;
        pending.bytes.extend_from_slice(payload);
        pending.next_chunk += 1;
        if pending.next_chunk < pending.chunk_count {
            self.pending = Some(pending);
            return Ok(None);
        }
        if pending.bytes.len() != pending.total_len {
            return Err("Yrs transfer length did not match its header".to_string());
        }
        Ok(Some(pending.bytes))
    }
}

/// The fields of a chunk frame between the magic and the payload: transfer
/// id, chunk index, chunk count, and total length, big-endian.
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

pub(super) async fn send_ws_message(
    socket: &mut WebSocket,
    message: &WsServerMessage,
) -> Result<(), String> {
    let json = serde_json::to_string(message).map_err(|error| error.to_string())?;
    socket
        .send(Message::Text(json.into()))
        .await
        .map_err(|error| error.to_string())
}
