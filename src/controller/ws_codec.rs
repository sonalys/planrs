//! The field primitives of the WebSocket wire format (FR-WS, DR-0052):
//! little-endian integers, 16-byte ids, length-prefixed text and bytes.
//! The messages built from them are generated into `ws_messages.rs` from
//! `websocket.protocol`.

use bytes::Bytes;
use std::ops::Range;
use uuid::Uuid;

fn length(len: usize) -> Result<u32, String> {
    u32::try_from(len).map_err(|_| format!("A field of {len} bytes does not fit a frame"))
}

/// Writes the fields of messages into one frame.
pub(super) struct Writer {
    buf: Vec<u8>,
}

impl Writer {
    pub(super) fn new() -> Self {
        Self::with_capacity(128)
    }

    pub(super) fn with_capacity(capacity: usize) -> Self {
        Self {
            buf: Vec::with_capacity(capacity),
        }
    }

    pub(super) fn is_empty(&self) -> bool {
        self.buf.is_empty()
    }

    pub(super) fn reserve(&mut self, additional: usize) {
        self.buf.reserve(additional);
    }

    pub(super) fn finish(self) -> Bytes {
        Bytes::from(self.buf)
    }

    pub(super) fn u8(&mut self, value: u8) {
        self.buf.push(value);
    }

    pub(super) fn bool(&mut self, value: bool) {
        self.buf.push(u8::from(value));
    }

    pub(super) fn u32(&mut self, value: u32) {
        self.buf.extend_from_slice(&value.to_le_bytes());
    }

    pub(super) fn i64(&mut self, value: i64) {
        self.buf.extend_from_slice(&value.to_le_bytes());
    }

    pub(super) fn uuid(&mut self, value: &Uuid) {
        self.buf.extend_from_slice(value.as_bytes());
    }

    /// The count of a list.
    pub(super) fn count(&mut self, count: usize) -> Result<(), String> {
        self.u32(length(count)?);
        Ok(())
    }

    pub(super) fn bytes(&mut self, value: &[u8]) -> Result<(), String> {
        self.u32(length(value.len())?);
        self.buf.extend_from_slice(value);
        Ok(())
    }

    pub(super) fn str(&mut self, value: &str) -> Result<(), String> {
        self.bytes(value.as_bytes())
    }

    /// JSON text written in place, its length filled in after.
    pub(super) fn json(&mut self, value: &impl serde::Serialize) -> Result<(), String> {
        let start = self.buf.len();
        self.u32(0);
        serde_json::to_writer(&mut self.buf, value).map_err(|error| error.to_string())?;
        let len = length(self.buf.len() - start - 4)?;
        self.buf[start..start + 4].copy_from_slice(&len.to_le_bytes());
        Ok(())
    }
}

/// Reads the fields of the messages of one frame. The generated code calls
/// only the primitives its messages need; the rest serve the other
/// direction, which tests read.
pub(super) struct Reader<'a> {
    frame: &'a Bytes,
    at: usize,
}

#[cfg_attr(
    not(test),
    allow(
        dead_code,
        reason = "the server reads browser messages only; tests read the rest"
    )
)]
impl<'a> Reader<'a> {
    pub(super) fn new(frame: &'a Bytes) -> Self {
        Self::starting_at(frame, 0)
    }

    pub(super) fn starting_at(frame: &'a Bytes, at: usize) -> Self {
        Self { frame, at }
    }

    pub(super) fn done(&self) -> bool {
        self.at >= self.frame.len()
    }

    /// How far into the frame it has read.
    pub(super) fn offset(&self) -> usize {
        self.at
    }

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

    fn array<const N: usize>(&mut self) -> Result<[u8; N], String> {
        let range = self.take(N)?;
        let mut bytes = [0; N];
        bytes.copy_from_slice(&self.frame[range]);
        Ok(bytes)
    }

    pub(super) fn u8(&mut self) -> Result<u8, String> {
        let range = self.take(1)?;
        Ok(self.frame[range.start])
    }

    pub(super) fn bool(&mut self) -> Result<bool, String> {
        match self.u8()? {
            0 => Ok(false),
            1 => Ok(true),
            other => Err(format!("{other} is not a boolean")),
        }
    }

    /// Whether an optional field follows.
    pub(super) fn present(&mut self) -> Result<bool, String> {
        match self.u8()? {
            0 => Ok(false),
            1 => Ok(true),
            other => Err(format!("{other} is not an option tag")),
        }
    }

    pub(super) fn u32(&mut self) -> Result<u32, String> {
        self.array().map(u32::from_le_bytes)
    }

    pub(super) fn i64(&mut self) -> Result<i64, String> {
        self.array().map(i64::from_le_bytes)
    }

    pub(super) fn uuid(&mut self) -> Result<Uuid, String> {
        self.array().map(Uuid::from_bytes)
    }

    /// The count of a list. It comes from the peer: callers grow with what
    /// they actually read, never reserve it.
    pub(super) fn count(&mut self) -> Result<usize, String> {
        usize::try_from(self.u32()?).map_err(|error| error.to_string())
    }

    /// A view of the frame, not a copy.
    pub(super) fn bytes(&mut self) -> Result<Bytes, String> {
        let len = self.count()?;
        let range = self.take(len)?;
        Ok(self.frame.slice(range))
    }

    pub(super) fn str(&mut self) -> Result<&'a str, String> {
        let len = self.count()?;
        let range = self.take(len)?;
        let frame: &'a Bytes = self.frame;
        std::str::from_utf8(&frame[range]).map_err(|error| error.to_string())
    }

    pub(super) fn string(&mut self) -> Result<String, String> {
        self.str().map(ToOwned::to_owned)
    }

    pub(super) fn json<T: serde::de::DeserializeOwned>(&mut self) -> Result<T, String> {
        serde_json::from_str(self.str()?).map_err(|error| error.to_string())
    }
}

/// Bytes as base64 in the serde shape of a message: the shape tests write
/// and read messages in.
pub(super) mod base64_bytes {
    use base64::{Engine, engine::general_purpose::STANDARD};
    use bytes::Bytes;

    pub(in crate::controller) fn serialize<S: serde::Serializer>(
        bytes: &Bytes,
        serializer: S,
    ) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&STANDARD.encode(bytes))
    }

    pub(in crate::controller) fn deserialize<'de, D: serde::Deserializer<'de>>(
        deserializer: D,
    ) -> Result<Bytes, D::Error> {
        let text = <String as serde::Deserialize>::deserialize(deserializer)?;
        STANDARD
            .decode(text)
            .map(Bytes::from)
            .map_err(serde::de::Error::custom)
    }
}
