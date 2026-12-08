//! Rows for `COPY … FROM STDIN WITH (FORMAT binary)`.
//!
//! The binary format is used instead of text or CSV because it has nothing to
//! escape: every field is a length followed by the value in the encoding the
//! wire protocol already uses for bind parameters, so CRDT bytes, JSON, and
//! text travel unchanged whatever they contain.
//!
//! Layout, from the PostgreSQL manual ("COPY", "Binary Format"): an 11-byte
//! signature, a 32-bit flags field, a 32-bit header extension length, then one
//! tuple per row (a 16-bit field count, and per field a 32-bit byte length, or
//! -1 for NULL, followed by that many bytes), then a 16-bit -1. Integers are
//! in network byte order.

use chrono::{DateTime, Utc};
use serde_json::Value;
use uuid::Uuid;

const SIGNATURE: &[u8; 11] = b"PGCOPY\n\xff\r\n\0";
/// `timestamptz` counts microseconds from 2000-01-01T00:00:00Z.
const POSTGRES_EPOCH_UNIX_SECONDS: i64 = 946_684_800;
/// The only version of the `jsonb` binary encoding; the JSON text follows.
const JSONB_VERSION: u8 = 1;

/// A row or field that does not fit the `COPY` it is written to.
#[derive(Debug, thiserror::Error)]
#[error("{0}")]
pub(super) struct CopyError(String);

/// The rows of one binary `COPY`, all with the same number of columns. Fields
/// are appended in column order after `row`.
pub(super) struct BinaryCopy {
    data: Vec<u8>,
    columns: i16,
    rows: u64,
    /// Fields the current row still needs.
    missing: i16,
}

impl BinaryCopy {
    pub(super) fn new(columns: i16) -> Self {
        let mut data = Vec::with_capacity(SIGNATURE.len() + 8);
        data.extend_from_slice(SIGNATURE);
        // No flags (the table has no OIDs) and no header extension.
        data.extend_from_slice(&0_i32.to_be_bytes());
        data.extend_from_slice(&0_i32.to_be_bytes());
        Self {
            data,
            columns,
            rows: 0,
            missing: 0,
        }
    }

    pub(super) fn rows(&self) -> u64 {
        self.rows
    }

    /// Starts a row. The previous one must have all its fields: a short row
    /// would make the server read the next row's bytes as this one's.
    pub(super) fn row(&mut self) -> Result<&mut Self, CopyError> {
        self.complete()?;
        self.data.extend_from_slice(&self.columns.to_be_bytes());
        self.missing = self.columns;
        self.rows += 1;
        Ok(self)
    }

    pub(super) fn null(&mut self) -> Result<&mut Self, CopyError> {
        self.claim()?;
        self.data.extend_from_slice(&(-1_i32).to_be_bytes());
        Ok(self)
    }

    pub(super) fn bool(&mut self, value: bool) -> Result<&mut Self, CopyError> {
        self.field(&[u8::from(value)])
    }

    pub(super) fn int8(&mut self, value: i64) -> Result<&mut Self, CopyError> {
        self.field(&value.to_be_bytes())
    }

    pub(super) fn uuid(&mut self, value: Uuid) -> Result<&mut Self, CopyError> {
        self.field(value.as_bytes())
    }

    pub(super) fn timestamptz(&mut self, value: DateTime<Utc>) -> Result<&mut Self, CopyError> {
        // Every `DateTime` is within 2^63 microseconds of the epoch, so this
        // cannot overflow.
        let seconds = value.timestamp() - POSTGRES_EPOCH_UNIX_SECONDS;
        self.int8(seconds * 1_000_000 + i64::from(value.timestamp_subsec_micros()))
    }

    pub(super) fn text(&mut self, value: &str) -> Result<&mut Self, CopyError> {
        self.field(value.as_bytes())
    }

    pub(super) fn bytea(&mut self, value: &[u8]) -> Result<&mut Self, CopyError> {
        self.field(value)
    }

    pub(super) fn jsonb(&mut self, value: &Value) -> Result<&mut Self, CopyError> {
        self.claim()?;
        // The length is known only once the JSON is written.
        let length_at = self.data.len();
        self.data.extend_from_slice(&[0; 4]);
        self.data.push(JSONB_VERSION);
        serde_json::to_writer(&mut self.data, value)
            .map_err(|error| CopyError(format!("Failed to encode JSON for COPY: {error}")))?;
        let length = field_length(self.data.len() - length_at - 4)?;
        self.data[length_at..length_at + 4].copy_from_slice(&length.to_be_bytes());
        Ok(self)
    }

    /// The complete `COPY` data: header, rows, and trailer.
    pub(super) fn finish(mut self) -> Result<Vec<u8>, CopyError> {
        self.complete()?;
        self.data.extend_from_slice(&(-1_i16).to_be_bytes());
        Ok(self.data)
    }

    fn field(&mut self, value: &[u8]) -> Result<&mut Self, CopyError> {
        self.claim()?;
        let length = field_length(value.len())?;
        self.data.extend_from_slice(&length.to_be_bytes());
        self.data.extend_from_slice(value);
        Ok(self)
    }

    fn claim(&mut self) -> Result<(), CopyError> {
        if self.missing == 0 {
            return Err(CopyError(format!(
                "A COPY row has more than its {} columns",
                self.columns
            )));
        }
        self.missing -= 1;
        Ok(())
    }

    fn complete(&self) -> Result<(), CopyError> {
        if self.missing == 0 {
            Ok(())
        } else {
            Err(CopyError(format!(
                "A COPY row is missing {} of its {} columns",
                self.missing, self.columns
            )))
        }
    }
}

fn field_length(bytes: usize) -> Result<i32, CopyError> {
    i32::try_from(bytes)
        .map_err(|_| CopyError(format!("A COPY field of {bytes} bytes is too large")))
}

/// Reads `COPY` data back into rows of optional field values, checking the
/// framing on the way.
#[cfg(test)]
pub(super) fn decode(data: &[u8]) -> Vec<Vec<Option<Vec<u8>>>> {
    fn take<'a>(rest: &mut &'a [u8], count: usize) -> &'a [u8] {
        let (taken, remaining) = rest.split_at(count);
        *rest = remaining;
        taken
    }
    let mut rest = data
        .strip_prefix(SIGNATURE)
        .and_then(|rest| rest.strip_prefix(&[0; 8]))
        .expect("header");
    let mut rows = Vec::new();
    loop {
        let fields = i16::from_be_bytes(take(&mut rest, 2).try_into().unwrap());
        if fields == -1 {
            break;
        }
        let mut row = Vec::new();
        for _ in 0..fields {
            let length = i32::from_be_bytes(take(&mut rest, 4).try_into().unwrap());
            // A negative length is NULL.
            row.push(
                usize::try_from(length)
                    .ok()
                    .map(|length| take(&mut rest, length).to_vec()),
            );
        }
        rows.push(row);
    }
    assert!(rest.is_empty(), "bytes after the trailer");
    rows
}

#[cfg(test)]
mod tests {
    use chrono::TimeZone;
    use serde_json::json;
    use sqlx::{Encode, Postgres, postgres::PgArgumentBuffer, types::Json};

    use super::*;

    const HEADER: &[u8] = b"PGCOPY\n\xff\r\n\0\0\0\0\0\0\0\0\0";
    const TRAILER: &[u8] = &[0xff, 0xff];

    /// What sqlx sends for `value` as a bind parameter, which PostgreSQL
    /// reads with the same receive function as a binary `COPY` field.
    fn bind_encoding<'q>(value: impl Encode<'q, Postgres>) -> Vec<u8> {
        let mut buffer = PgArgumentBuffer::default();
        let _ = value.encode(&mut buffer).unwrap();
        buffer.to_vec()
    }

    fn one_field(
        write: impl FnOnce(&mut BinaryCopy) -> Result<&mut BinaryCopy, CopyError>,
    ) -> Vec<u8> {
        let mut copy = BinaryCopy::new(1);
        write(copy.row().unwrap()).unwrap();
        let rows = decode(&copy.finish().unwrap());
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].len(), 1);
        rows[0][0].clone().expect("a value, not NULL")
    }

    #[test]
    fn empty_copy_is_header_and_trailer() {
        let copy = BinaryCopy::new(3);
        assert_eq!(copy.rows(), 0);
        assert_eq!(copy.finish().unwrap(), [HEADER, TRAILER].concat());
    }

    #[test]
    fn rows_are_framed_field_by_field() {
        let id = Uuid::parse_str("0190a000-0000-7000-8000-000000000001").unwrap();
        let mut copy = BinaryCopy::new(4);
        copy.row()
            .unwrap()
            .uuid(id)
            .unwrap()
            .int8(258)
            .unwrap()
            .bool(true)
            .unwrap()
            .null()
            .unwrap();
        copy.row()
            .unwrap()
            .null()
            .unwrap()
            .int8(-1)
            .unwrap()
            .bool(false)
            .unwrap()
            .text("é")
            .unwrap();
        assert_eq!(copy.rows(), 2);

        let mut expected = HEADER.to_vec();
        // First tuple: four fields.
        expected.extend_from_slice(&[0, 4]);
        expected.extend_from_slice(&[0, 0, 0, 16]);
        expected.extend_from_slice(&[
            0x01, 0x90, 0xa0, 0x00, 0x00, 0x00, 0x70, 0x00, 0x80, 0x00, 0x00, 0x00, 0x00, 0x00,
            0x00, 0x01,
        ]);
        expected.extend_from_slice(&[0, 0, 0, 8, 0, 0, 0, 0, 0, 0, 1, 2]);
        expected.extend_from_slice(&[0, 0, 0, 1, 1]);
        expected.extend_from_slice(&[0xff, 0xff, 0xff, 0xff]);
        // Second tuple.
        expected.extend_from_slice(&[0, 4]);
        expected.extend_from_slice(&[0xff, 0xff, 0xff, 0xff]);
        expected.extend_from_slice(&[0, 0, 0, 8, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
        expected.extend_from_slice(&[0, 0, 0, 1, 0]);
        expected.extend_from_slice(&[0, 0, 0, 2, 0xc3, 0xa9]);
        expected.extend_from_slice(TRAILER);
        assert_eq!(copy.finish().unwrap(), expected);
    }

    #[test]
    fn values_use_the_bind_parameter_encodings() {
        let id = Uuid::now_v7();
        assert_eq!(one_field(|copy| copy.uuid(id)), bind_encoding(id));
        for value in [0, 1, -1, 258, i64::MAX, i64::MIN] {
            assert_eq!(one_field(|copy| copy.int8(value)), bind_encoding(value));
        }
        for value in [true, false] {
            assert_eq!(one_field(|copy| copy.bool(value)), bind_encoding(value));
        }
        let text = "tab\t newline\n return\r backslash \\N \\. quote \" ünïcödé 日本語 🎉";
        assert_eq!(one_field(|copy| copy.text(text)), bind_encoding(text));
        assert_eq!(one_field(|copy| copy.text("")), Vec::<u8>::new());
        let bytes: Vec<u8> = (0..=255).collect();
        assert_eq!(
            one_field(|copy| copy.bytea(&bytes)),
            bind_encoding(bytes.as_slice())
        );
        assert_eq!(one_field(|copy| copy.bytea(&bytes)), bytes);
        for value in [
            json!({}),
            json!(null),
            json!({
                "title": text,
                "nested": { "key \"quoted\"": [text, null, 1.5, -3, true], "\\": "\n" }
            }),
        ] {
            assert_eq!(
                one_field(|copy| copy.jsonb(&value)),
                bind_encoding(Json(&value))
            );
        }
        for value in [
            Utc.with_ymd_and_hms(2000, 1, 1, 0, 0, 0).unwrap(),
            Utc.with_ymd_and_hms(1969, 7, 20, 20, 17, 40).unwrap(),
            Utc.timestamp_opt(1_796_042_096, 789_012_000).unwrap(),
            Utc.timestamp_opt(-1, 999_999_000).unwrap(),
            Utc::now(),
        ] {
            assert_eq!(
                one_field(|copy| copy.timestamptz(value)),
                bind_encoding(value),
                "{value}"
            );
        }
    }

    #[test]
    fn timestamps_count_microseconds_from_2000() {
        let micros = |value: DateTime<Utc>| {
            i64::from_be_bytes(
                one_field(|copy| copy.timestamptz(value))
                    .try_into()
                    .unwrap(),
            )
        };
        let epoch = Utc.with_ymd_and_hms(2000, 1, 1, 0, 0, 0).unwrap();
        assert_eq!(micros(epoch), 0);
        assert_eq!(micros(epoch + chrono::Duration::microseconds(1)), 1);
        assert_eq!(micros(epoch - chrono::Duration::microseconds(1)), -1);
        // 9830 days after the epoch, at 12:34:56.789012.
        assert_eq!(
            micros(
                Utc.with_ymd_and_hms(2026, 11, 30, 12, 34, 56).unwrap()
                    + chrono::Duration::microseconds(789_012)
            ),
            (9830 * 86_400 + 12 * 3600 + 34 * 60 + 56) * 1_000_000 + 789_012
        );
        // Finer than PostgreSQL stores: the microsecond it falls in.
        assert_eq!(micros(epoch + chrono::Duration::nanoseconds(1_999)), 1);
        assert_eq!(micros(epoch - chrono::Duration::nanoseconds(1)), -1);
        for extreme in [DateTime::<Utc>::MIN_UTC, DateTime::<Utc>::MAX_UTC] {
            assert_eq!(
                i128::from(micros(extreme)),
                (i128::from(extreme.timestamp()) - 946_684_800) * 1_000_000
                    + i128::from(extreme.timestamp_subsec_micros())
            );
        }
    }

    #[test]
    fn jsonb_is_the_version_byte_and_the_json_text() {
        let value = json!({ "a": "line\nbreak \\ \"quoted\" é", "b": [1, null] });
        let field = one_field(|copy| copy.jsonb(&value));
        assert_eq!(field[0], 1);
        assert_eq!(serde_json::from_slice::<Value>(&field[1..]).unwrap(), value);
        // JSON escapes control characters itself; the field has no raw ones.
        assert!(!field.contains(&b'\n'));
    }

    #[test]
    fn fields_keep_their_boundaries_whatever_they_contain() {
        // Values that look like framing: a NULL length, a trailer, a header.
        let awkward: [&[u8]; 5] = [
            &[0xff, 0xff, 0xff, 0xff],
            &[0xff, 0xff],
            SIGNATURE,
            &[],
            b"\\.\n",
        ];
        let mut copy = BinaryCopy::new(2);
        for value in awkward {
            copy.row().unwrap().bytea(value).unwrap().null().unwrap();
        }
        let rows = decode(&copy.finish().unwrap());
        assert_eq!(
            rows,
            awkward
                .iter()
                .map(|value| vec![Some(value.to_vec()), None])
                .collect::<Vec<_>>()
        );
    }

    #[test]
    fn rows_must_have_exactly_their_columns() {
        let mut short = BinaryCopy::new(2);
        short.row().unwrap().int8(1).unwrap();
        assert!(short.row().is_err());
        assert!(short.finish().is_err());

        let mut long = BinaryCopy::new(1);
        assert!(long.row().unwrap().int8(1).unwrap().int8(2).is_err());
        assert!(long.null().is_err());

        let mut unopened = BinaryCopy::new(1);
        assert!(unopened.bool(true).is_err());
    }
}
