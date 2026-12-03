//! A WebSocket client for router tests. It speaks the binary wire format
//! (FR-WS) to the server and lets tests write and read messages in their
//! serde shape: a text message is one JSON message, a binary message is a
//! 16-byte document id followed by an update or a chunk of one.

use super::ws_protocol::{
    ClientItem, WIRE_VERSION, WsClientMessage,
    testing::{ServerItem, client_frame, decode_server_frame},
};
use crate::ports::repository::DocumentId;
use axum::http::header::COOKIE;
use base64::{Engine, engine::general_purpose::STANDARD as BASE64};
use bytes::Bytes;
use futures_util::{SinkExt, StreamExt};
use serde_json::json;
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
        let item = match message {
            Message::Text(text) => {
                let message: WsClientMessage = serde_json::from_str(&text)
                    .unwrap_or_else(|error| panic!("{text} is not a message: {error}"));
                ClientItem::Message(message)
            }
            Message::Binary(bytes) => {
                let (id, payload) = bytes.split_at(16);
                ClientItem::Update {
                    document_id: DocumentId::from(Uuid::from_slice(id).unwrap()),
                    payload: Bytes::copy_from_slice(payload),
                }
            }
            other => return self.raw.send(other).await,
        };
        self.raw.send(Message::Binary(client_frame(&item))).await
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
        for item in decode_server_frame(&frame).expect("the server sent a readable frame") {
            self.pending.push_back(match item {
                ServerItem::Update {
                    document_id,
                    payload,
                } => {
                    let mut bytes = document_id.as_bytes().to_vec();
                    bytes.extend_from_slice(&payload);
                    Message::Binary(bytes.into())
                }
                ServerItem::Awareness {
                    document_id,
                    update,
                } => Message::Text(
                    json!({
                        "type": "awareness",
                        "document_id": document_id,
                        "update": BASE64.encode(update),
                    })
                    .to_string()
                    .into(),
                ),
                ServerItem::Message(message) => {
                    Message::Text(serde_json::to_string(&message).unwrap().into())
                }
            });
        }
        self.pending.pop_front().map(Ok)
    }

    pub(super) async fn close(&mut self, frame: Option<CloseFrame>) -> Result<(), Error> {
        self.raw.close(frame).await
    }
}
