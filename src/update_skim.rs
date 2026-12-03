//! Reads a v1 CRDT update without the Yrs decoder, before anything else
//! does (NFR-RELIABILITY-022, DR-0056).
//!
//! Yrs decodes nested values, and later walks, deletes, and serializes
//! nested shared types, by recursion with no depth limit, and a stack
//! overflow ends the process. A client's update is therefore read here
//! first, with loops and explicit stacks only:
//!
//! - a value (`Any`) may nest lists and maps [`MAX_VALUE_DEPTH`] deep;
//! - the shared types an update adds may nest [`MAX_TYPE_DEPTH`] deep among
//!   themselves; the caller adds the depth of the type they attach to;
//! - only the content and type kinds the product writes are accepted, so no
//!   sub-document or legacy hook is ever built.
//!
//! The reader mirrors `yrs` 0.28.2 (`Update::decode`, `ItemContent::decode`,
//! `Any::decode`, and its variable-length integers) byte for byte; where
//! the two disagree, [`crate::crdt`] refuses the update. It also yields the
//! update's id (FR-COLLAB-018), so bytes from a connection nobody is signed
//! in on never reach the Yrs decoder.

use std::collections::BTreeMap;

/// How deep the lists and maps of one value may nest.
pub const MAX_VALUE_DEPTH: usize = 32;

/// How deep shared types may nest in a document.
pub const MAX_TYPE_DEPTH: u32 = 100;

/// Why an update was refused before it was decoded.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SkimError {
    /// The bytes are not a v1 update, or hold a kind of content the product
    /// never writes.
    Malformed,
    /// A value nests lists or maps deeper than [`MAX_VALUE_DEPTH`].
    ValueTooDeep,
    /// Shared types nest deeper than [`MAX_TYPE_DEPTH`].
    TypesTooDeep,
}

impl std::fmt::Display for SkimError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(match self {
            Self::Malformed => "the bytes are not an update",
            Self::ValueTooDeep => "a value nests deeper than a document may hold",
            Self::TypesTooDeep => "content nests deeper than a document may hold",
        })
    }
}

/// What an update holds, as far as the checks and its id need it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Skim {
    /// For each client, its lowest clock and the end of its highest block,
    /// over the items and garbage-collected ranges the update adds (skipped
    /// ranges do not count).
    pub ranges: Ranges,
    /// How deep the shared types the update adds nest among themselves: 0
    /// when it adds none, 1 when none of them holds another.
    pub new_type_depth: u32,
}

const BLOCK_GC: u8 = 0;
const BLOCK_SKIP: u8 = 10;
const HAS_ORIGIN: u8 = 0b1000_0000;
const HAS_RIGHT_ORIGIN: u8 = 0b0100_0000;
const HAS_PARENT_SUB: u8 = 0b0010_0000;

const CONTENT_DELETED: u8 = 1;
const CONTENT_JSON: u8 = 2;
const CONTENT_BINARY: u8 = 3;
const CONTENT_STRING: u8 = 4;
const CONTENT_EMBED: u8 = 5;
const CONTENT_FORMAT: u8 = 6;
const CONTENT_TYPE: u8 = 7;
const CONTENT_ANY: u8 = 8;

const TYPE_ARRAY: u8 = 0;
const TYPE_MAP: u8 = 1;
const TYPE_TEXT: u8 = 2;
const TYPE_XML_ELEMENT: u8 = 3;
const TYPE_XML_FRAGMENT: u8 = 4;
const TYPE_XML_TEXT: u8 = 6;

type Id = (u64, u32);

/// Each client's lowest clock and the end of its highest block.
pub type Ranges = BTreeMap<u64, (u32, u32)>;

/// An item's depth is not worked out yet.
const UNKNOWN: u32 = u32::MAX;
/// An item's depth waits on the items it was placed by.
const OPEN: u32 = u32::MAX - 1;

/// Where an item says it goes.
#[derive(Clone, Copy)]
enum Placement {
    /// In a root type.
    Root,
    /// In the type the item `Id` creates.
    Parent(Id),
    /// Next to the items it names: in whatever type holds them.
    Beside(Option<Id>, Option<Id>),
}

/// One item of the update: `len` clocks of `client` from `clock`.
struct Item {
    client: u64,
    clock: u32,
    len: u32,
    placement: Placement,
}

struct Reader<'a> {
    bytes: &'a [u8],
    at: usize,
}

impl<'a> Reader<'a> {
    fn u8(&mut self) -> Result<u8, SkimError> {
        let byte = *self.bytes.get(self.at).ok_or(SkimError::Malformed)?;
        self.at += 1;
        Ok(byte)
    }

    fn take(&mut self, len: usize) -> Result<&'a [u8], SkimError> {
        let end = self.at.checked_add(len).ok_or(SkimError::Malformed)?;
        let slice = self.bytes.get(self.at..end).ok_or(SkimError::Malformed)?;
        self.at = end;
        Ok(slice)
    }

    /// `yrs::encoding::varint::read_var_u64`, shift wrap included.
    fn var_u64(&mut self) -> Result<u64, SkimError> {
        let mut num: u64 = 0;
        let mut len: u32 = 0;
        loop {
            let byte = self.u8()?;
            num |= u64::from(byte & 0b0111_1111).wrapping_shl(len);
            len += 7;
            if byte < 0b1000_0000 {
                return Ok(num);
            }
            if len > 70 {
                return Err(SkimError::Malformed);
            }
        }
    }

    /// `yrs::encoding::varint::read_var_u32`, shift wrap included.
    fn var_u32(&mut self) -> Result<u32, SkimError> {
        let mut num: u32 = 0;
        let mut len: u32 = 0;
        loop {
            let byte = self.u8()?;
            num |= u32::from(byte & 0b0111_1111).wrapping_shl(len);
            len += 7;
            if byte < 0b1000_0000 {
                return Ok(num);
            }
            if len > 70 {
                return Err(SkimError::Malformed);
            }
        }
    }

    /// The bytes of a signed variable-length integer; its value is not
    /// needed.
    fn skip_var_i64(&mut self) -> Result<(), SkimError> {
        if self.u8()? & 0b1000_0000 == 0 {
            return Ok(());
        }
        let mut len: u32 = 6;
        loop {
            // Yrs shifts by `len`; past 63 that overflows, and panics where
            // overflow is checked.
            if len >= 64 {
                return Err(SkimError::Malformed);
            }
            let byte = self.u8()?;
            len += 7;
            if byte < 0b1000_0000 {
                return Ok(());
            }
            if len > 70 {
                return Err(SkimError::Malformed);
            }
        }
    }

    fn buf(&mut self) -> Result<&'a [u8], SkimError> {
        let len = self.var_u32()?;
        self.take(len as usize)
    }

    fn string(&mut self) -> Result<&'a str, SkimError> {
        std::str::from_utf8(self.buf()?).map_err(|_| SkimError::Malformed)
    }

    fn id(&mut self) -> Result<Id, SkimError> {
        Ok((self.var_u64()?, self.var_u32()?))
    }

    /// One value, with a stack of the lists and maps it is inside of
    /// instead of recursion.
    fn value(&mut self) -> Result<(), SkimError> {
        // Elements still to read, and whether each has a key before it.
        let mut open: Vec<(u64, bool)> = Vec::new();
        loop {
            match self.u8()? {
                // undefined, null, false, true
                127 | 126 | 121 | 120 => {}
                125 => self.skip_var_i64()?,
                124 => {
                    self.take(4)?;
                }
                123 | 122 => {
                    self.take(8)?;
                }
                119 => {
                    self.string()?;
                }
                116 => {
                    self.buf()?;
                }
                tag @ (118 | 117) => {
                    let len = self.var_u64()?;
                    if open.len() == MAX_VALUE_DEPTH {
                        return Err(SkimError::ValueTooDeep);
                    }
                    open.push((len, tag == 118));
                }
                _ => return Err(SkimError::Malformed),
            }
            // The value just read ends every list or map it was the last
            // element of; the next element of the innermost open one, if
            // any, is read next.
            loop {
                let Some((remaining, keyed)) = open.last_mut() else {
                    return Ok(());
                };
                if *remaining == 0 {
                    open.pop();
                    continue;
                }
                *remaining -= 1;
                if *keyed {
                    self.string()?;
                }
                break;
            }
        }
    }
}

/// The ranges of `update`, after every check but the depth of the shared
/// types it adds: what naming an update needs (FR-COLLAB-018). It keeps
/// nothing per item, so it is safe on bytes nobody has vouched for yet.
///
/// # Errors
///
/// [`SkimError`] when the bytes are not an update the product could have
/// written, or nest a value too deep.
pub fn ranges(update: &[u8]) -> Result<Ranges, SkimError> {
    Ok(read(update, None)?.0)
}

/// Reads `update` and checks it; see the module documentation.
///
/// # Errors
///
/// [`SkimError`] when the bytes are not an update the product could have
/// written, or nest values or shared types too deep.
pub fn skim(update: &[u8]) -> Result<Skim, SkimError> {
    // Most updates add no shared type (typing, deleting, setting a value):
    // their items are listed only when one does.
    let (ranges, types) = read(update, None)?;
    if types == 0 {
        return Ok(Skim {
            ranges,
            new_type_depth: 0,
        });
    }
    let mut items = Vec::new();
    let mut created = Vec::new();
    read(update, Some((&mut items, &mut created)))?;
    Ok(Skim {
        ranges,
        new_type_depth: new_type_depth(&items, &created)?,
    })
}

type Listing<'a> = (&'a mut Vec<Item>, &'a mut Vec<usize>);

/// Reads the update's blocks: each client's range, and how many shared
/// types the update creates. With `listing`, also every item and which of
/// them create a type.
fn read(update: &[u8], mut listing: Option<Listing<'_>>) -> Result<(Ranges, usize), SkimError> {
    let mut reader = Reader {
        bytes: update,
        at: 0,
    };
    let mut ranges = Ranges::new();
    let mut types = 0usize;
    let mut sections = std::collections::BTreeSet::new();
    let clients = reader.var_u32()?;
    for _ in 0..clients {
        let blocks = reader.var_u32()?;
        let client = reader.var_u64()?;
        // An update lists a client once. Listed twice, its blocks could
        // overlap, and Yrs would integrate one clock twice.
        if !sections.insert(client) {
            return Err(SkimError::Malformed);
        }
        let mut clock = reader.var_u32()?;
        for _ in 0..blocks {
            let info = reader.u8()?;
            let (len, counted) = match info {
                BLOCK_SKIP => {
                    let len = reader.var_u32()?;
                    if len == 0 {
                        return Err(SkimError::Malformed);
                    }
                    (len, false)
                }
                BLOCK_GC => {
                    let len = reader.var_u32()?;
                    if len == 0 {
                        return Err(SkimError::Malformed);
                    }
                    (len, true)
                }
                info => {
                    let origin = (info & HAS_ORIGIN != 0).then(|| reader.id()).transpose()?;
                    let right_origin = (info & HAS_RIGHT_ORIGIN != 0)
                        .then(|| reader.id())
                        .transpose()?;
                    let placement = if origin.is_none() && right_origin.is_none() {
                        let placement = if reader.var_u32()? == 1 {
                            reader.string()?;
                            Placement::Root
                        } else {
                            Placement::Parent(reader.id()?)
                        };
                        if info & HAS_PARENT_SUB != 0 {
                            reader.string()?;
                        }
                        placement
                    } else {
                        Placement::Beside(origin, right_origin)
                    };
                    let (len, is_type) = content(&mut reader, info)?;
                    if is_type {
                        types += 1;
                    }
                    // An item placed by itself: nothing integrates it, and
                    // Yrs keeps it in a state it cannot encode (y-crdt #720).
                    let own = |(of, at): Id| of == client && at >= clock && at - clock < len;
                    let names_itself = match placement {
                        Placement::Root => false,
                        Placement::Parent(id) => own(id),
                        Placement::Beside(left, right) => {
                            left.is_some_and(own) || right.is_some_and(own)
                        }
                    };
                    if names_itself {
                        return Err(SkimError::Malformed);
                    }
                    // Yrs drops an item of no length and keeps the clock.
                    if len > 0
                        && let Some((items, created)) = listing.as_mut()
                    {
                        if is_type {
                            created.push(items.len());
                        }
                        items.push(Item {
                            client,
                            clock,
                            len,
                            placement,
                        });
                    }
                    (len, true)
                }
            };
            let end = clock.checked_add(len).ok_or(SkimError::Malformed)?;
            if counted && len > 0 {
                ranges
                    .entry(client)
                    .and_modify(|(from, to)| {
                        *from = (*from).min(clock);
                        *to = (*to).max(end);
                    })
                    .or_insert((clock, end));
            }
            clock = end;
        }
    }
    // The delete set follows. It holds no nested data, so the Yrs decoder
    // reads it.
    Ok((ranges, types))
}

/// An item's content: the clocks it takes, and whether it creates a type.
fn content(reader: &mut Reader<'_>, info: u8) -> Result<(u32, bool), SkimError> {
    Ok(match info & 0b1111 {
        CONTENT_DELETED => (reader.var_u32()?, false),
        CONTENT_JSON => {
            // Yrs reads one string more than the count says.
            let count = reader.var_u32()?;
            let mut strings = 0u32;
            if i32::try_from(count).is_ok() {
                for _ in 0..=count {
                    reader.string()?;
                    strings += 1;
                }
            }
            (strings, false)
        }
        CONTENT_BINARY => {
            reader.buf()?;
            (1, false)
        }
        CONTENT_STRING => {
            let units = reader.string()?.encode_utf16().count();
            (
                u32::try_from(units).map_err(|_| SkimError::Malformed)?,
                false,
            )
        }
        CONTENT_EMBED => {
            // JSON text; `serde_json` bounds its depth itself.
            reader.string()?;
            (1, false)
        }
        CONTENT_FORMAT => {
            reader.string()?;
            reader.string()?;
            (1, false)
        }
        CONTENT_TYPE => {
            match reader.u8()? {
                TYPE_ARRAY | TYPE_MAP | TYPE_TEXT | TYPE_XML_FRAGMENT | TYPE_XML_TEXT => {}
                TYPE_XML_ELEMENT => {
                    reader.string()?;
                }
                // Hooks, sub-documents, weak links, and undefined types:
                // nothing writes them.
                _ => return Err(SkimError::Malformed),
            }
            (1, true)
        }
        CONTENT_ANY => {
            let count = reader.var_u32()?;
            for _ in 0..count {
                reader.value()?;
            }
            (count, false)
        }
        // Sub-documents and unknown kinds.
        _ => return Err(SkimError::Malformed),
    })
}

/// How deep the types the update creates nest among themselves.
///
/// An item lies in the type its parent names, or in the type that holds the
/// items it was made next to. A type one level below a type of this update
/// is one deeper than it; a type whose parent is a root, or an item the
/// update does not hold, starts at depth 1 (the caller adds how deep that
/// item lies in the document).
fn new_type_depth(items: &[Item], created: &[usize]) -> Result<u32, SkimError> {
    // Items by client and clock, to find the one an id lies in.
    let mut order: Vec<usize> = (0..items.len()).collect();
    order.sort_unstable_by_key(|&index| (items[index].client, items[index].clock));
    let find = |(client, clock): Id| -> Option<usize> {
        let after = order.partition_point(|&index| {
            let item = &items[index];
            (item.client, item.clock) <= (client, clock)
        });
        let index = *order.get(after.checked_sub(1)?)?;
        let item = &items[index];
        (item.client == client && clock - item.clock < item.len).then_some(index)
    };
    let mut makes_type = vec![false; items.len()];
    for &index in created {
        makes_type[index] = true;
    }

    // `inside[i]`: how deep, among the update's own types, the type that
    // holds item `i` lies; 0 when that type is not of this update.
    let mut inside = vec![UNKNOWN; items.len()];
    let mut deepest = 0u32;
    let mut stack: Vec<usize> = Vec::new();
    for start in 0..items.len() {
        if inside[start] != UNKNOWN {
            continue;
        }
        stack.push(start);
        while let Some(&index) = stack.last() {
            // The items this one's place depends on.
            let (first, second, below) = match items[index].placement {
                Placement::Root => (None, None, false),
                Placement::Parent(id) => (find(id), None, true),
                Placement::Beside(left, right) => {
                    (left.and_then(find), right.and_then(find), false)
                }
            };
            let mut waiting = false;
            let mut depth = 0u32;
            for dependency in [first, second].into_iter().flatten() {
                match inside[dependency] {
                    UNKNOWN if dependency != index => {
                        inside[index] = OPEN;
                        stack.push(dependency);
                        waiting = true;
                    }
                    // An item placed by itself, or by items placed by it:
                    // nothing integrates it.
                    UNKNOWN | OPEN => return Err(SkimError::Malformed),
                    known => {
                        // Below a type: one deeper than where that type
                        // lies. Beside an item: where that item lies.
                        depth = depth.max(if below { known + 1 } else { known });
                    }
                }
            }
            if waiting {
                continue;
            }
            inside[index] = depth;
            if makes_type[index] {
                deepest = deepest.max(depth + 1);
                if deepest > MAX_TYPE_DEPTH {
                    return Err(SkimError::TypesTooDeep);
                }
            }
            stack.pop();
        }
    }
    Ok(deepest)
}

/// The id of an update (FR-COLLAB-018): `client:from-to` for each client in
/// ascending order, joined by commas; `None` when it adds no items.
#[must_use]
pub fn id_of(ranges: &Ranges) -> Option<String> {
    if ranges.is_empty() {
        return None;
    }
    Some(
        ranges
            .iter()
            .map(|(client, (from, to))| format!("{client}:{from}-{to}"))
            .collect::<Vec<_>>()
            .join(","),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use yrs::updates::decoder::Decode;
    use yrs::{
        Any, Array, ArrayPrelim, Doc, Map, MapPrelim, MapRef, ReadTxn, StateVector, Text, Transact,
        Update, WriteTxn, XmlElementPrelim, XmlFragment, XmlTextPrelim,
    };

    fn state(doc: &Doc) -> Vec<u8> {
        doc.transact()
            .encode_state_as_update_v1(&StateVector::default())
    }

    /// What the Yrs decoder says the update adds, as [`Skim::ranges`].
    fn yrs_ranges(update: &[u8]) -> Ranges {
        let decoded = Update::decode_v1(update).unwrap();
        decoded
            .insertions(true)
            .iter()
            .filter_map(|(client, ranges)| {
                let from = ranges.iter().map(|range| range.start).min()?;
                let to = ranges.iter().map(|range| range.end).max()?;
                Some((client.get(), (from, to)))
            })
            .collect()
    }

    /// `depth` lists, each holding the next, as one value.
    fn nested_value(depth: usize) -> Vec<u8> {
        // One client, one block: client 1, clock 0; an item in root "r"
        // holding one `Any`.
        let mut bytes = vec![1, 1, 1, 0, CONTENT_ANY, 1, 1, b'r', 1];
        for _ in 0..depth {
            bytes.extend([117, 1]);
        }
        bytes.push(126);
        bytes.push(0);
        bytes
    }

    // NFR-RELIABILITY-022
    #[test]
    fn the_ranges_match_the_yrs_decoder_for_every_kind_of_content() {
        let doc = Doc::with_client_id(7);
        let map = doc.get_or_insert_map("properties");
        let text = doc.get_or_insert_text("text");
        let array = doc.get_or_insert_array("blocks");
        let fragment = doc.get_or_insert_xml_fragment("page-body");
        {
            let mut txn = doc.transact_mut();
            map.insert(&mut txn, "title", "Héllo 👩‍🚀");
            map.insert(&mut txn, "n", 5.5);
            map.insert(
                &mut txn,
                "nested",
                Any::from_json(r#"{"a":[1,{"b":null}],"c":"x","d":-70000}"#).unwrap(),
            );
            map.insert(&mut txn, "bytes", Any::Buffer(vec![1u8, 2, 3].into()));
            text.insert(&mut txn, 0, "one 👩‍🚀 two");
            text.format(
                &mut txn,
                0,
                3,
                [("bold".into(), Any::Bool(true))].into_iter().collect(),
            );
            text.insert_embed(&mut txn, 1, Any::from_json(r#"{"image":"x"}"#).unwrap());
            array.insert_range(&mut txn, 0, ["a", "b", "c"]);
            let nested: MapRef = array.insert(&mut txn, 1, MapPrelim::default());
            nested.insert(&mut txn, "k", ArrayPrelim::from(["v"]));
            let paragraph = fragment.insert(&mut txn, 0, XmlElementPrelim::empty("paragraph"));
            paragraph.insert(&mut txn, 0, XmlTextPrelim::new("typed"));
        }
        let before = doc.transact().state_vector();
        let first = state(&doc);
        {
            let mut txn = doc.transact_mut();
            // Offsets count bytes here: stay clear of the emoji.
            text.remove_range(&mut txn, 0, 2);
            array.remove(&mut txn, 0);
            map.remove(&mut txn, "n");
            text.insert(&mut txn, 0, "later");
        }
        let second = doc.transact().encode_state_as_update_v1(&before);
        // Garbage-collected ranges and deleted content.
        let third = state(&doc);
        // A merge leaves a skipped range between two clients' blocks.
        let other = Doc::with_client_id(3);
        other.get_or_insert_text("text");
        {
            let mut txn = other.transact_mut();
            let text = txn.get_or_insert_text("text");
            text.insert(&mut txn, 0, "abc");
        }
        let early = state(&other);
        let sv = other.transact().state_vector();
        {
            let mut txn = other.transact_mut();
            let text = txn.get_or_insert_text("text");
            text.insert(&mut txn, 3, "def");
        }
        {
            let mut txn = other.transact_mut();
            let text = txn.get_or_insert_text("text");
            text.insert(&mut txn, 0, "ghi");
        }
        let sv_later = other.transact().state_vector();
        {
            let mut txn = other.transact_mut();
            let text = txn.get_or_insert_text("text");
            text.insert(&mut txn, 1, "jkl");
        }
        let late = other.transact().encode_state_as_update_v1(&sv_later);
        let gapped = yrs::merge_updates_v1([early.as_slice(), late.as_slice()]).unwrap();
        let middle = other.transact().encode_state_as_update_v1(&sv);

        for (name, update) in [
            ("first", &first),
            ("second", &second),
            ("third", &third),
            ("gapped", &gapped),
            ("middle", &middle),
            ("empty", &vec![0, 0]),
        ] {
            let skimmed = skim(update).unwrap_or_else(|error| panic!("{name}: {error}"));
            assert_eq!(skimmed.ranges, yrs_ranges(update), "{name}");
        }
        // Two types in the array's map, one in the fragment's paragraph.
        assert_eq!(skim(&first).unwrap().new_type_depth, 2);
        assert_eq!(skim(&second).unwrap().new_type_depth, 0);
        assert_eq!(id_of(&ranges(&[0, 0]).unwrap()), None);
        assert_eq!(id_of(&ranges(&early).unwrap()).as_deref(), Some("3:0-3"));
        assert_eq!(ranges(&first).unwrap(), skim(&first).unwrap().ranges);
    }

    // NFR-RELIABILITY-022
    #[test]
    fn a_value_nested_too_deep_is_refused_without_recursion() {
        let allowed = nested_value(MAX_VALUE_DEPTH);
        assert!(skim(&allowed).is_ok());
        assert_eq!(yrs_ranges(&allowed), skim(&allowed).unwrap().ranges);
        assert_eq!(
            skim(&nested_value(MAX_VALUE_DEPTH + 1)),
            Err(SkimError::ValueTooDeep)
        );
        // Deep enough to overflow the stack of a decoder that recurses.
        assert_eq!(skim(&nested_value(2_000_000)), Err(SkimError::ValueTooDeep));
    }

    /// `depth` maps, each holding the next under key "k", in root "r".
    fn nested_types(depth: u32, by_sibling: bool) -> Vec<u8> {
        let doc = Doc::with_client_id(9);
        let root = doc.get_or_insert_map("r");
        let mut txn = doc.transact_mut();
        let mut current: MapRef = root.insert(&mut txn, "k", MapPrelim::default());
        for _ in 1..depth {
            if by_sibling {
                // The next type lies beside an item of this one, so its
                // parent is not named: it is the one that item has.
                let list = current.insert(&mut txn, "k", ArrayPrelim::from(["x"]));
                current = list.insert(&mut txn, 1, MapPrelim::default());
            } else {
                current = current.insert(&mut txn, "k", MapPrelim::default());
            }
        }
        drop(txn);
        state(&doc)
    }

    // NFR-RELIABILITY-022
    #[test]
    fn the_depth_of_new_types_is_counted_through_parents_and_siblings() {
        assert_eq!(skim(&nested_types(1, false)).unwrap().new_type_depth, 1);
        assert_eq!(skim(&nested_types(5, false)).unwrap().new_type_depth, 5);
        // A map in a list in a map…: two types a step.
        assert_eq!(skim(&nested_types(4, true)).unwrap().new_type_depth, 7);
        assert_eq!(
            skim(&nested_types(MAX_TYPE_DEPTH, false))
                .unwrap()
                .new_type_depth,
            MAX_TYPE_DEPTH
        );
        assert_eq!(
            skim(&nested_types(MAX_TYPE_DEPTH + 1, false)),
            Err(SkimError::TypesTooDeep)
        );
        assert_eq!(
            skim(&nested_types(MAX_TYPE_DEPTH, true)),
            Err(SkimError::TypesTooDeep)
        );
        // Many types side by side are not deep.
        let doc = Doc::with_client_id(4);
        let fragment = doc.get_or_insert_xml_fragment("page-body");
        {
            let mut txn = doc.transact_mut();
            for index in 0..500 {
                let paragraph =
                    fragment.insert(&mut txn, index, XmlElementPrelim::empty("paragraph"));
                paragraph.insert(&mut txn, 0, XmlTextPrelim::new("text"));
            }
        }
        assert_eq!(skim(&state(&doc)).unwrap().new_type_depth, 2);
    }

    // NFR-RELIABILITY-022
    #[test]
    fn content_nothing_writes_and_broken_bytes_are_refused() {
        // A sub-document (content 9) and a legacy hook type (type 5).
        assert_eq!(
            skim(&[1, 1, 1, 0, 9, 1, 1, b'r', 1, b'g', 118, 0, 0]),
            Err(SkimError::Malformed)
        );
        assert_eq!(
            skim(&[1, 1, 1, 0, CONTENT_TYPE, 1, 1, b'r', 5, 0]),
            Err(SkimError::Malformed)
        );
        // An item placed beside itself, and two placed beside each other.
        assert_eq!(
            skim(&[1, 1, 1, 0, CONTENT_TYPE | HAS_ORIGIN, 1, 0, TYPE_MAP, 0]),
            Err(SkimError::Malformed)
        );
        assert_eq!(
            skim(&[
                1,
                2,
                1,
                0,
                CONTENT_TYPE | HAS_ORIGIN,
                1,
                1,
                TYPE_MAP,
                CONTENT_TYPE | HAS_ORIGIN,
                1,
                0,
                TYPE_MAP,
                0
            ]),
            Err(SkimError::Malformed)
        );
        for broken in [
            &b"not an update"[..],
            &[],
            &[1],
            &[0xff, 0xff, 0xff],
            &[1, 1, 1, 0, 4],
        ] {
            assert_eq!(skim(broken), Err(SkimError::Malformed), "{broken:?}");
        }
        // One client listed twice: the second block would be integrated
        // over the first.
        assert_eq!(
            skim(&[
                2,
                1,
                1,
                0,
                CONTENT_ANY,
                1,
                1,
                b'r',
                1,
                126,
                1,
                1,
                0,
                CONTENT_ANY,
                1,
                1,
                b'r',
                1,
                126,
                0
            ]),
            Err(SkimError::Malformed)
        );
        // An integer of more bytes than a 64-bit one has: Yrs would shift
        // past its width reading it.
        let mut long_integer = vec![1, 1, 1, 0, CONTENT_ANY, 1, 1, b'r', 1, 125];
        long_integer.extend([0x80; 10]);
        long_integer.extend([0, 0]);
        assert_eq!(skim(&long_integer), Err(SkimError::Malformed));
        // A string that is not UTF-8.
        assert_eq!(
            skim(&[1, 1, 1, 0, CONTENT_STRING, 1, 1, b'r', 2, 0xc3, 0x28, 0]),
            Err(SkimError::Malformed)
        );
    }
}
