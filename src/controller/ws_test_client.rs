//! A WebSocket client for router tests. It speaks the binary wire format
//! (FR-WS) to the server and lets tests write and read messages in their
//! serde shape: a text message is one JSON message, a binary message is a
//! 16-byte document id followed by an update or a chunk of one.

use super::ws_protocol::{
    WIRE_VERSION, WsClientMessage, WsServerMessage,
    testing::{client_frame, decode_server_frame},
};
use crate::ports::repository::DocumentId;
use axum::http::header::COOKIE;
use bytes::Bytes;
use futures_util::{SinkExt, StreamExt};
use std::collections::VecDeque;
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream, connect_async,
    tungstenite::{Error, Message, client::IntoClientRequest, protocol::CloseFrame},
};
use uuid::Uuid;

pub(super) type RawSocket = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;

pub(super) struct ClientSocket {
    raw: RawSocket,
    /// Messages of a frame already read, not yet returned.
    pending: VecDeque<Message>,
}

/// `url` with the wire version the tests speak (FR-WS-001).
pub(super) fn with_wire_version(url: &str) -> String {
    format!("{url}?wire={WIRE_VERSION}")
}

/// Opens `url` (`ws://…/api/ws`) with the current wire version, signed in
/// with `session_token` when given.
pub(super) async fn connect(url: &str, session_token: Option<&str>) -> ClientSocket {
    let mut request = with_wire_version(url).into_client_request().unwrap();
    if let Some(token) = session_token {
        request
            .headers_mut()
            .insert(COOKIE, format!("session={token}").parse().unwrap());
    }
    let (raw, _) = connect_async(request).await.unwrap();
    ClientSocket {
        raw,
        pending: VecDeque::new(),
    }
}

impl ClientSocket {
    /// The socket itself, for tests of the frames.
    pub(super) fn raw(&mut self) -> &mut RawSocket {
        &mut self.raw
    }

    /// Sends a JSON message or a `[document id][update]` binary message as
    /// a frame of its own.
    pub(super) async fn send(&mut self, message: Message) -> Result<(), Error> {
        let message = match message {
            Message::Text(text) => {
                let mut value: serde_json::Value = serde_json::from_str(&text)
                    .unwrap_or_else(|error| panic!("{text} is not JSON: {error}"));
                // A subscription names no state vector unless the test does.
                if value["type"] == "subscribe" && value.get("state_vector").is_none() {
                    value["state_vector"] = serde_json::Value::String(String::new());
                }
                serde_json::from_value(value)
                    .unwrap_or_else(|error| panic!("{text} is not a message: {error}"))
            }
            Message::Binary(bytes) => {
                let (id, payload) = bytes.split_at(16);
                WsClientMessage::Update {
                    document_id: DocumentId::from(Uuid::from_slice(id).unwrap()),
                    payload: Bytes::copy_from_slice(payload),
                }
            }
            other => return self.raw.send(other).await,
        };
        self.raw.send(Message::Binary(client_frame(&message))).await
    }

    /// The next message: each message of a frame in turn.
    pub(super) async fn next(&mut self) -> Option<Result<Message, Error>> {
        if let Some(message) = self.pending.pop_front() {
            return Some(Ok(message));
        }
        let message = self.raw.next().await?;
        let Ok(Message::Binary(frame)) = message else {
            return Some(message);
        };
        for message in decode_server_frame(&frame).expect("the server sent a readable frame") {
            self.pending.push_back(match message {
                WsServerMessage::Update {
                    document_id,
                    payload,
                } => {
                    let mut bytes = document_id.as_bytes().to_vec();
                    bytes.extend_from_slice(&payload);
                    Message::Binary(bytes.into())
                }
                // Awareness bytes in base64, as the serde shape has them.
                message => Message::Text(serde_json::to_string(&message).unwrap().into()),
            });
        }
        self.pending.pop_front().map(Ok)
    }

    pub(super) async fn close(&mut self, frame: Option<CloseFrame>) -> Result<(), Error> {
        self.raw.close(frame).await
    }
}
