//! The WebSocket wire format: JSON messages, and binary frames that carry
//! Yrs updates, chunked when they are large.

use super::error::HandlerError;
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

/// True when the client sends no further frame of this update after this
/// one: an unchunked update, the last chunk of a transfer, or a chunk whose
/// header announces no later chunk. A refused update is answered on this
/// frame, so a chunked transfer gets one answer, not one per chunk.
pub(super) fn ends_update(frame: &[u8]) -> bool {
    let Some(chunk) = frame.strip_prefix(WS_CHUNK_MAGIC.as_slice()) else {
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

    /// Adds a frame's payload. `Ok(None)` while a chunked transfer awaits
    /// more chunks. An error ends the transfer; it is final only when the
    /// update is over the size limit, since every other break says nothing
    /// about the update itself.
    pub(super) fn push(&mut self, frame: &[u8]) -> Result<Option<Vec<u8>>, UpdateRefusal> {
        let result = self.push_chunk(frame);
        if result.is_err() {
            self.pending = None;
        }
        result
    }

    pub(super) fn push_chunk(&mut self, frame: &[u8]) -> Result<Option<Vec<u8>>, UpdateRefusal> {
        let Some(chunk) = frame.strip_prefix(WS_CHUNK_MAGIC.as_slice()) else {
            if self.pending.is_some() {
                return Err(UpdateRefusal::for_now(
                    "Received an unchunked update during a chunked transfer",
                ));
            }
            return Ok(Some(frame.to_vec()));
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

/// Adds a binary frame's payload to its document's transfer on one
/// connection (FR-COLLAB-018). `Ok(None)` while a chunked transfer awaits
/// more chunks. A document has an entry only while a chunked transfer of it
/// is in progress, so frames naming any number of documents leave nothing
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
