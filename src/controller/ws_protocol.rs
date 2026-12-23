use super::error::HandlerError;
use super::ws_codec::{Reader, Writer};
use super::ws_messages::{self, Scope};
pub(super) use super::ws_messages::{
    ClientMessage as WsClientMessage, ServerMessage as WsServerMessage,
    SubscriptionMode as WsSubscriptionMode, WIRE_MISMATCH_CLOSE_CODE, WIRE_VERSION,
};
use crate::ports::repository::{DocumentId, DocumentSectionChange, RepositoryError};
use axum::extract::ws::{Message, WebSocket};
use bytes::Bytes;
use futures_util::SinkExt;
use serde_json::Value;
use std::collections::HashMap;
use uuid::Uuid;

pub(super) const WS_CHUNK_SIZE: usize = 256 * 1024;

pub(super) const WS_CHUNK_HEADER_SIZE: usize = 40;

const MAX_WS_UPDATE_SIZE: usize = 256 * 1024 * 1024;
const _: () = assert!(MAX_WS_UPDATE_SIZE >= crate::ports::repository::MAX_DOCUMENT_STATE_BYTES);

pub(super) const WS_CHUNK_MAGIC: &[u8; 8] = b"YRSCHNK1";
const UPDATE_MESSAGE_HEAD: usize = 1 + 16 + 4 + 8;
pub(super) const MAX_CLIENT_FRAME: usize =
    UPDATE_MESSAGE_HEAD + WS_CHUNK_HEADER_SIZE + WS_CHUNK_SIZE;

impl WsClientMessage {
    pub(super) fn document_id(&self) -> Option<DocumentId> {
        match self {
            Self::Update { document_id, .. }
            | Self::Awareness { document_id, .. }
            | Self::Subscribe { document_id, .. }
            | Self::Unsubscribe { document_id, .. }
            | Self::AwarenessRequest { document_id }
            | Self::GetSection { document_id, .. }
            | Self::SetSection { document_id, .. }
            | Self::DefineShape { document_id, .. } => Some(*document_id),
            Self::RefreshNotifications => None,
        }
    }

    pub(super) fn is_awareness(&self) -> bool {
        matches!(self, Self::Awareness { .. } | Self::AwarenessRequest { .. })
    }
    pub(super) const fn kind_name(&self) -> &'static str {
        match self {
            Self::Update { .. } => "update",
            Self::Awareness { .. } => "awareness",
            Self::Subscribe { .. } => "subscribe",
            Self::Unsubscribe { .. } => "unsubscribe",
            Self::AwarenessRequest { .. } => "awareness_request",
            Self::GetSection { .. } => "get_section",
            Self::SetSection { .. } => "set_section",
            Self::DefineShape { .. } => "define_shape",
            Self::RefreshNotifications => "refresh_notifications",
        }
    }
}

impl WsSubscriptionMode {
    pub(super) fn scope(&self) -> Scope {
        match self {
            Self::Stream => Scope::Stream,
            Self::Document => Scope::Document,
            Self::Sections { .. } => Scope::Sections,
        }
    }

    pub(super) fn accepts_writes(&self) -> bool {
        matches!(self, Self::Stream | Self::Document)
    }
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
pub(super) struct FrameWriter {
    writer: Writer,
}

impl FrameWriter {
    pub(super) fn new() -> Self {
        Self {
            writer: Writer::new(),
        }
    }

    pub(super) fn is_empty(&self) -> bool {
        self.writer.is_empty()
    }

    pub(super) fn finish(self) -> Bytes {
        self.writer.finish()
    }

    pub(super) fn message(&mut self, message: &WsServerMessage) -> Result<(), String> {
        message.write(&mut self.writer)
    }

    pub(super) fn update(&mut self, document_id: DocumentId, payload: &[u8]) -> Result<(), String> {
        self.writer.reserve(UPDATE_MESSAGE_HEAD + payload.len());
        ws_messages::write_update(&mut self.writer, &document_id, payload)
    }

    pub(super) fn awareness(
        &mut self,
        document_id: DocumentId,
        update: &[u8],
    ) -> Result<(), String> {
        self.writer.reserve(UPDATE_MESSAGE_HEAD + update.len());
        ws_messages::write_awareness(&mut self.writer, &document_id, update)
    }
    pub(super) fn section_event(
        &mut self,
        document_id: DocumentId,
        id: i64,
        section: &str,
        value: Option<&Value>,
    ) -> Result<(), String> {
        ws_messages::write_section_event(
            &mut self.writer,
            &document_id,
            id,
            section,
            value.is_some(),
            value,
        )
    }
    fn chunk(
        &mut self,
        document_id: DocumentId,
        transfer_id: &Uuid,
        index: u32,
        chunk_count: u32,
        total_len: u64,
        chunk: &[u8],
    ) -> Result<(), String> {
        let mut payload = Vec::with_capacity(WS_CHUNK_HEADER_SIZE + chunk.len());
        payload.extend_from_slice(WS_CHUNK_MAGIC);
        payload.extend_from_slice(transfer_id.as_bytes());
        payload.extend_from_slice(&index.to_be_bytes());
        payload.extend_from_slice(&chunk_count.to_be_bytes());
        payload.extend_from_slice(&total_len.to_be_bytes());
        payload.extend_from_slice(chunk);
        self.update(document_id, &payload)
    }
}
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
#[derive(Default)]
pub(super) struct FramePacker {
    frames: Vec<Bytes>,
    parts: Vec<Bytes>,
    len: usize,
}

impl FramePacker {
    pub(super) fn push(&mut self, answer: Vec<Bytes>) {
        let mut answer = answer.into_iter();
        match (answer.next(), answer.len()) {
            (None, _) => {}
            (Some(frame), 0) => {
                if !self.parts.is_empty() && self.len + frame.len() > WS_CHUNK_SIZE {
                    self.flush();
                }
                self.len += frame.len();
                self.parts.push(frame);
            }
            (Some(first), _) => {
                self.flush();
                self.frames.push(first);
                self.frames.extend(answer);
            }
        }
    }

    fn flush(&mut self) {
        match self.parts.len() {
            0 => {}
            1 => self.frames.extend(self.parts.pop()),
            _ => {
                let mut frame = Vec::with_capacity(self.len);
                for part in self.parts.drain(..) {
                    frame.extend_from_slice(&part);
                }
                self.frames.push(Bytes::from(frame));
            }
        }
        self.len = 0;
    }

    pub(super) fn finish(mut self) -> Vec<Bytes> {
        self.flush();
        self.frames
    }
}
pub(super) fn awareness_frame(document_id: DocumentId, update: &[u8]) -> Result<Bytes, String> {
    let mut writer = FrameWriter::new();
    writer.awareness(document_id, update)?;
    Ok(writer.finish())
}
pub(super) struct ClientMessages {
    frame: Bytes,
    at: usize,
}

pub(super) fn client_messages(frame: Bytes) -> ClientMessages {
    ClientMessages { frame, at: 0 }
}

impl Iterator for ClientMessages {
    type Item = Result<(WsClientMessage, usize), String>;

    fn next(&mut self) -> Option<Self::Item> {
        if self.at >= self.frame.len() {
            return None;
        }
        let start = self.at;
        let mut reader = Reader::starting_at(&self.frame, start);
        let message = WsClientMessage::read(&mut reader);
        self.at = if message.is_ok() {
            reader.offset()
        } else {
            self.frame.len()
        };
        Some(message.map(|message| (message, self.at - start)))
    }
}
#[derive(Debug, PartialEq, Eq)]
pub(super) struct UpdateRefusal {
    pub(super) message: String,
    pub(super) retry: bool,
}

impl UpdateRefusal {
    pub(super) fn of_update(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            retry: false,
        }
    }
    pub(super) fn for_now(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            retry: true,
        }
    }
    pub(super) fn from_error(error: HandlerError) -> Self {
        let retry = matches!(
            &error,
            HandlerError::Repository(error)
                if !error.is_caller_error()
                    || matches!(
                        error,
                        RepositoryError::MissingPredecessors
                            | RepositoryError::ValidationBusy
                            | RepositoryError::PermissionGenerationChanged
                    )
        );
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
pub(super) const MAX_WS_BUFFERED: usize = MAX_WS_UPDATE_SIZE;

struct PendingUpdate {
    id: DocumentId,
    next_chunk: u32,
    chunk_count: u32,
    total_len: usize,
    bytes: Vec<u8>,
}

impl UpdateAssembler {
    pub(super) fn buffered(&self) -> usize {
        self.pending
            .as_ref()
            .map_or(0, |pending| pending.bytes.len())
    }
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
        let mut pending = if let Some(pending) = self.pending.take() {
            pending
        } else {
            if index != 0 {
                return Err(UpdateRefusal::for_now(
                    "Yrs transfer did not start with the first chunk",
                ));
            }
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
struct ChunkHeader {
    id: DocumentId,
    index: u32,
    chunk_count: u32,
    total_len: u64,
}

impl ChunkHeader {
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
pub(super) async fn send_frame(socket: &mut WebSocket, frame: Bytes) -> Result<(), String> {
    socket
        .send(Message::Binary(frame))
        .await
        .map_err(|error| error.to_string())
}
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

    use super::{Reader, Writer, WsClientMessage, WsServerMessage};
    use bytes::Bytes;
    pub(in crate::controller) fn decode_server_frame(
        frame: &Bytes,
    ) -> Result<Vec<WsServerMessage>, String> {
        let mut reader = Reader::new(frame);
        let mut messages = Vec::new();
        while !reader.done() {
            messages.push(WsServerMessage::read(&mut reader)?);
        }
        Ok(messages)
    }
    pub(in crate::controller) fn client_frame(message: &WsClientMessage) -> Bytes {
        let mut writer = Writer::new();
        message.write(&mut writer).unwrap();
        writer.finish()
    }
}

#[cfg(test)]
mod tests {
    use super::testing::{client_frame, decode_server_frame};
    use super::*;
    use crate::auth::AccessRelation;
    use crate::ports::repository::{ObjectId, SubjectId, UserId};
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

    fn server_vectors() -> Vec<(&'static str, Vec<WsServerMessage>)> {
        let document_id = document();
        vec![
            (
                "update",
                vec![WsServerMessage::Update {
                    document_id,
                    payload: Bytes::from_static(&[1, 2, 3, 250]),
                }],
            ),
            (
                "awareness",
                vec![WsServerMessage::Awareness {
                    document_id,
                    update: Bytes::from_static(&[1, 170, 9, 4, 110, 117, 108, 108]),
                }],
            ),
            (
                "subscribed_stream_with_state",
                vec![
                    WsServerMessage::Subscribed {
                        document_id,
                        scope: Scope::Stream,
                        last_event_id: 48_213,
                        sections: None,
                        since: false,
                        epoch: 0,
                    },
                    WsServerMessage::Update {
                        document_id,
                        payload: Bytes::from_static(&[0, 0]),
                    },
                ],
            ),
            (
                "subscribed_sections",
                vec![WsServerMessage::Subscribed {
                    document_id,
                    scope: Scope::Sections,
                    last_event_id: 0,
                    sections: Some(vec!["properties".into(), "checked".into()]),
                    since: false,
                    epoch: 2,
                }],
            ),
            (
                "document_event",
                vec![WsServerMessage::DocumentEvent {
                    document_id,
                    id: 9_007_199_254_740_991,
                    actor_id: Some(UserId::parse(ACTOR).unwrap()),
                    created_at: Some("2026-12-03T10:15:42.123456+00:00".into()),
                    resync: false,
                }],
            ),
            (
                "document_event_resync",
                vec![WsServerMessage::DocumentEvent {
                    document_id,
                    id: 7,
                    actor_id: None,
                    created_at: None,
                    resync: true,
                }],
            ),
            (
                "section_event",
                vec![WsServerMessage::SectionEvent {
                    document_id,
                    id: 48_215,
                    section: "properties".into(),
                    present: true,
                    value: Some(json!({ "title": "Café ☕", "done": true, "n": -1.5 })),
                }],
            ),
            (
                "section_event_absent",
                vec![WsServerMessage::SectionEvent {
                    document_id,
                    id: 48_216,
                    section: "checked".into(),
                    present: false,
                    value: None,
                }],
            ),
            (
                "section",
                vec![WsServerMessage::Section {
                    document_id,
                    section: "checked".into(),
                    present: true,
                    value: Some(json!(null)),
                }],
            ),
            (
                "update_ack",
                vec![WsServerMessage::UpdateAck {
                    document_id,
                    update_id: "1234567890:812-845".into(),
                    id: 48_213,
                }],
            ),
            (
                "update_rejected",
                vec![WsServerMessage::UpdateRejected {
                    document_id,
                    update_id: Some("h:0123456789abcdef".into()),
                    message: "Forbidden".into(),
                    retry: false,
                }],
            ),
            (
                "update_rejected_without_id",
                vec![WsServerMessage::UpdateRejected {
                    document_id,
                    update_id: None,
                    message: "Invalid Yrs chunk size".into(),
                    retry: true,
                }],
            ),
            (
                "awareness_request",
                vec![WsServerMessage::AwarenessRequest { document_id }],
            ),
            (
                "access_changed",
                vec![WsServerMessage::AccessChanged {
                    relations: vec![
                        AccessRelation {
                            subject_id: SubjectId::user(UserId::parse(ACTOR).unwrap()),
                            object_type: "document".into(),
                            object_id: ObjectId::parse(DOCUMENT),
                            relation: "editor".into(),
                        },
                        AccessRelation {
                            subject_id: SubjectId::parse("group:member").unwrap(),
                            object_type: "folder".into(),
                            object_id: ObjectId::parse("workspace"),
                            relation: "viewer".into(),
                        },
                    ],
                }],
            ),
            (
                "access_changed_empty",
                vec![WsServerMessage::AccessChanged {
                    relations: Vec::new(),
                }],
            ),
            (
                "error",
                vec![WsServerMessage::Error {
                    document_id: Some(document_id),
                    message: "Document not found".into(),
                }],
            ),
            (
                "error_without_document",
                vec![WsServerMessage::Error {
                    document_id: None,
                    message: "Invalid message: the message ends early".into(),
                }],
            ),
            (
                "notifications_changed",
                vec![WsServerMessage::NotificationsChanged {
                    notification: Some(json!({
                        "id": "0194b4d2-1f00-7000-8000-000000000001",
                        "kind": "mention",
                        "title": "Alice mentioned you"
                    })),
                    read_cursor: Some(json!({
                        "read_at": "2026-12-15T12:00:00Z",
                        "notification_id": "0194b4d2-1f00-7000-8000-000000000001"
                    })),
                }],
            ),
            (
                "notifications_changed_empty",
                vec![WsServerMessage::NotificationsChanged {
                    notification: None,
                    read_cursor: None,
                }],
            ),
            (
                "document_reset",
                vec![
                    WsServerMessage::DocumentReset {
                        document_id,
                        id: 48_220,
                        actor_id: Some(UserId::parse(ACTOR).unwrap()),
                        created_at: Some("2026-12-18T21:00:00+00:00".into()),
                        epoch: 3,
                    },
                    WsServerMessage::Update {
                        document_id,
                        payload: Bytes::from_static(&[0, 0]),
                    },
                ],
            ),
            (
                "notifications_snapshot",
                vec![WsServerMessage::NotificationsSnapshot {
                    items: vec![json!({
                        "id": "0194b4d2-1f00-7000-8000-000000000001",
                        "kind": "mention",
                        "title": "Alice mentioned you"
                    })],
                    next_cursor: Some(
                        "2026-12-15T12:00:00Z|0194b4d2-1f00-7000-8000-000000000001".into(),
                    ),
                    read_cursor: Some(json!({
                        "read_at": "2026-12-15T12:00:00Z",
                        "notification_id": "0194b4d2-1f00-7000-8000-000000000001"
                    })),
                }],
            ),
            (
                "notifications_snapshot_empty",
                vec![WsServerMessage::NotificationsSnapshot {
                    items: Vec::new(),
                    next_cursor: None,
                    read_cursor: None,
                }],
            ),
            (
                "recurring_tasks_changed",
                vec![WsServerMessage::RecurringTasksChanged {
                    checked_at_ms: 1_797_336_000_000,
                    tasks: vec![json!({
                        "document_id": DOCUMENT,
                        "task_id": "task-1",
                        "title": "Pay bills",
                        "status": "due",
                        "due": true,
                        "due_at_ms": 1_797_335_000_000_i64
                    })],
                }],
            ),
        ]
    }
    fn client_vectors() -> Vec<(&'static str, Value)> {
        vec![
            (
                "update",
                json!({ "type": "update", "document_id": DOCUMENT, "payload": "AQID+g==", "epoch": 1 }),
            ),
            (
                "awareness",
                json!({ "type": "awareness", "document_id": DOCUMENT, "update": "AaoJBG51bGw=" }),
            ),
            (
                "subscribe_stream",
                json!({ "type": "subscribe", "document_id": DOCUMENT, "mode": { "kind": "stream" }, "state_vector": "AQUD", "epoch": 1 }),
            ),
            (
                "subscribe_document",
                json!({ "type": "subscribe", "document_id": DOCUMENT, "mode": { "kind": "document" }, "state_vector": "", "epoch": 0 }),
            ),
            (
                "subscribe_sections",
                json!({ "type": "subscribe", "document_id": DOCUMENT, "mode": { "kind": "sections", "sections": ["properties", "checked"] }, "state_vector": "", "epoch": 0 }),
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
            (
                "refresh_notifications",
                json!({ "type": "refresh_notifications" }),
            ),
        ]
    }

    fn vectors() -> Value {
        let server = server_vectors()
            .into_iter()
            .map(|(name, messages)| {
                let mut writer = FrameWriter::new();
                for message in &messages {
                    writer.message(message).unwrap();
                }
                let frame = writer.finish();
                assert_eq!(decode_server_frame(&frame).unwrap(), messages, "{name}");
                json!({ "name": name, "hex": hex(&frame), "messages": messages })
            })
            .collect::<Vec<_>>();
        let client = client_vectors()
            .into_iter()
            .map(|(name, json)| {
                let message: WsClientMessage = serde_json::from_value(json.clone()).unwrap();
                let frame = client_frame(&message);
                let read = client_messages(frame.clone())
                    .map(|message| message.unwrap().0)
                    .collect::<Vec<_>>();
                assert_eq!(read, vec![message], "{name}");
                json!({ "name": name, "hex": hex(&frame), "message": json })
            })
            .collect::<Vec<_>>();
        json!({ "version": WIRE_VERSION, "server": server, "client": client })
    }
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
                    "the wire layout changed: raise `version` in websocket.protocol first"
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
    #[test]
    fn a_frame_is_read_until_its_first_unreadable_message() {
        let document_id = document();
        let request = client_frame(&WsClientMessage::AwarenessRequest { document_id });
        let mut frame = request.to_vec();
        frame.push(99);
        frame.extend_from_slice(document_id.as_bytes());
        frame.extend_from_slice(&request);
        let read = client_messages(Bytes::from(frame)).collect::<Vec<_>>();
        assert_eq!(read.len(), 2);
        assert!(matches!(
            &read[0],
            Ok((WsClientMessage::AwarenessRequest { .. }, 17))
        ));
        assert!(read[1].is_err());
        let mut overrun = vec![1];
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
        assert!(matches!(first[0], WsServerMessage::AwarenessRequest { .. }));
        let mut assembler = UpdateAssembler::default();
        let mut whole = None;
        for frame in &frames {
            let messages = decode_server_frame(frame).unwrap();
            let Some(WsServerMessage::Update { payload, .. }) = messages.last() else {
                panic!("each frame ends with a chunk");
            };
            whole = assembler.push(payload).unwrap();
        }
        assert_eq!(whole, Some(update));

        let small = frames_with_update(FrameWriter::new(), document_id, &[1, 2, 3]).unwrap();
        assert_eq!(
            decode_server_frame(&small[0]).unwrap(),
            vec![WsServerMessage::Update {
                document_id,
                payload: Bytes::from_static(&[1, 2, 3]),
            }]
        );
    }
    #[test]
    fn answers_share_frames_up_to_a_chunk_and_chunked_states_keep_theirs() {
        let document_id = document();
        let error = |text: &str| WsServerMessage::Error {
            document_id: Some(document_id),
            message: text.to_string(),
        };
        let answer = |text: &str| {
            let mut writer = FrameWriter::new();
            writer.message(&error(text)).unwrap();
            vec![writer.finish()]
        };
        let state = |len: usize| {
            frames_with_update(FrameWriter::new(), document_id, &vec![7u8; len]).unwrap()
        };
        let mut packer = FramePacker::default();
        packer.push(answer("one"));
        packer.push(answer("two"));
        packer.push(state(WS_CHUNK_SIZE));
        packer.push(answer("three"));
        packer.push(state(WS_CHUNK_SIZE + 1));
        packer.push(answer("four"));
        packer.push(Vec::new());
        packer.push(answer("five"));
        let frames: Vec<Vec<WsServerMessage>> = packer
            .finish()
            .iter()
            .map(|frame| decode_server_frame(frame).unwrap())
            .collect();
        assert_eq!(frames.len(), 6);
        assert_eq!(frames[0], [error("one"), error("two")]);
        assert!(
            matches!(&frames[1][..], [WsServerMessage::Update { payload, .. }] if payload.len() == WS_CHUNK_SIZE)
        );
        assert_eq!(frames[2], [error("three")]);
        for chunk in &frames[3..5] {
            assert!(
                matches!(&chunk[..], [WsServerMessage::Update { payload, .. }] if payload.starts_with(WS_CHUNK_MAGIC))
            );
        }
        assert_eq!(frames[5], [error("four"), error("five")]);
    }
}
