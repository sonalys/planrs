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
    pending: VecDeque<Message>,
}
pub(super) fn with_wire_version(url: &str) -> String {
    format!("{url}?wire={WIRE_VERSION}")
}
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
    pub(super) fn raw(&mut self) -> &mut RawSocket {
        &mut self.raw
    }
    pub(super) async fn send(&mut self, message: Message) -> Result<(), Error> {
        let message = match message {
            Message::Text(text) => {
                let mut value: serde_json::Value = serde_json::from_str(&text)
                    .unwrap_or_else(|error| panic!("{text} is not JSON: {error}"));
                if value["type"] == "subscribe" {
                    if value.get("state_vector").is_none() {
                        value["state_vector"] = serde_json::Value::String(String::new());
                    }
                    if value.get("epoch").is_none() {
                        value["epoch"] = serde_json::json!(0);
                    }
                }
                if value["type"] == "update" && value.get("epoch").is_none() {
                    value["epoch"] = serde_json::json!(0);
                }
                serde_json::from_value(value)
                    .unwrap_or_else(|error| panic!("{text} is not a message: {error}"))
            }
            Message::Binary(bytes) => {
                let (id, payload) = bytes.split_at(16);
                WsClientMessage::Update {
                    document_id: DocumentId::from(Uuid::from_slice(id).unwrap()),
                    payload: Bytes::copy_from_slice(payload),
                    epoch: 0,
                }
            }
            other => return self.raw.send(other).await,
        };
        self.raw.send(Message::Binary(client_frame(&message))).await
    }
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
                message => Message::Text(serde_json::to_string(&message).unwrap().into()),
            });
        }
        self.pending.pop_front().map(Ok)
    }

    pub(super) async fn send_update_with_epoch(
        &mut self,
        document_id: DocumentId,
        payload: &[u8],
        epoch: i64,
    ) -> Result<(), Error> {
        let message = WsClientMessage::Update {
            document_id,
            payload: Bytes::copy_from_slice(payload),
            epoch,
        };
        self.raw.send(Message::Binary(client_frame(&message))).await
    }

    pub(super) async fn close(&mut self, frame: Option<CloseFrame>) -> Result<(), Error> {
        self.raw.close(frame).await
    }

    pub(super) fn drain_initial_user_snapshots(&mut self) {
        while let Some(Message::Text(text)) = self.pending.front() {
            let Ok(value) = serde_json::from_str::<serde_json::Value>(text) else {
                break;
            };
            if matches!(
                value["type"].as_str(),
                Some("notifications_snapshot" | "recurring_tasks_changed")
            ) {
                self.pending.pop_front();
            } else {
                break;
            }
        }
    }
}
