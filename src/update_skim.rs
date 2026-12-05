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
//!   sub-document or legacy hook is ever built;
//! - a root's name tells what it is, and what an update puts in it fits: a
//!   keyed plain value in a map, a plain value in a list, an element or a
//!   text in rich text, and shared types nowhere else
//!   (NFR-RELIABILITY-025, DR-0058).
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

/// What the name of a root that is a flat map of plain values starts with
/// (DR-0058). The name of a root starts with its kind, and that is all
/// this side knows of a root: which roots a document has, and what they
/// are for, is the business of whoever writes them.
pub const MAP_ROOT_PREFIX: &str = "map:";

/// What the name of a root that is a list of plain values starts with.
pub const LIST_ROOT_PREFIX: &str = "list:";

/// What the name of a rich-text root starts with. Rich text is the one
/// place shared types nest: elements and texts, in a tree.
pub const TEXT_ROOT_PREFIX: &str = "text:";

/// Whether `name` is the name of a rich-text root.
#[must_use]
pub fn is_text_root(name: &str) -> bool {
    root_kind(name) == Some(RootKind::Text)
}

/// What a root is, told by its name alone.
#[derive(Clone, Copy, PartialEq, Eq)]
enum RootKind {
    Map,
    List,
    Text,
}

fn root_kind(name: &str) -> Option<RootKind> {
    if name.len() > MAX_ROOT_NAME_BYTES {
        return None;
    }
    [
        (MAP_ROOT_PREFIX, RootKind::Map),
        (LIST_ROOT_PREFIX, RootKind::List),
        (TEXT_ROOT_PREFIX, RootKind::Text),
    ]
    .into_iter()
    // A kind alone names no root.
    .find(|(prefix, _)| name.len() > prefix.len() && name.starts_with(prefix))
    .map(|(_, kind)| kind)
}

/// How long a root's name may be.
pub const MAX_ROOT_NAME_BYTES: usize = 128;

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
    /// Whether an item of the update is placed in a root by its name: the
    /// only way an update makes a root the document did not have.
    pub names_root: bool,
    /// The items of the document, not of the update, that a shared type of
    /// the update is placed next to: the type lands in whatever holds them,
    /// which only the document can tell ([`type_anchors`]).
    pub type_anchors: Vec<Id>,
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

const TYPE_XML_ELEMENT: u8 = 3;
const TYPE_XML_TEXT: u8 = 6;

pub type Id = (u64, u32);

/// Each client's lowest clock and the end of its highest block.
pub type Ranges = BTreeMap<u64, (u32, u32)>;

/// An item's depth is not worked out yet.
const UNKNOWN: u32 = u32::MAX;
/// An item's depth waits on the items it was placed by.
const OPEN: u32 = u32::MAX - 1;

/// Where an item says it goes.
#[derive(Clone, Copy)]
enum Placement {
    /// In a root type, of the kind its name says.
    Root(RootKind),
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
    Ok(read(update, None)?.ranges)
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
    let Read {
        ranges,
        types,
        names_root,
    } = read(update, None)?;
    if types == 0 {
        return Ok(Skim {
            ranges,
            new_type_depth: 0,
            names_root,
            type_anchors: Vec::new(),
        });
    }
    let mut items = Vec::new();
    let mut created = Vec::new();
    read(update, Some((&mut items, &mut created)))?;
    Ok(Skim {
        ranges,
        // First: it refuses items placed by one another, so the walk of
        // `type_anchors` ends.
        new_type_depth: new_type_depth(&items, &created)?,
        names_root,
        type_anchors: type_anchors(&items, &created)?,
    })
}

/// What one pass over an update yields.
struct Read {
    ranges: Ranges,
    /// How many shared types the update creates.
    types: usize,
    /// Whether an item is placed in a root by its name.
    names_root: bool,
}

type Listing<'a> = (&'a mut Vec<Item>, &'a mut Vec<usize>);

/// Reads the update's blocks: each client's range, and how many shared
/// types the update creates. With `listing`, also every item and which of
/// them create a type.
fn read(update: &[u8], mut listing: Option<Listing<'_>>) -> Result<Read, SkimError> {
    let mut reader = Reader {
        bytes: update,
        at: 0,
    };
    let mut ranges = Ranges::new();
    let mut types = 0usize;
    let mut names_root = false;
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
                    let mut in_root = None;
                    let placement = if origin.is_none() && right_origin.is_none() {
                        let keyed = info & HAS_PARENT_SUB != 0;
                        let placement = if reader.var_u32()? == 1 {
                            // The root's name tells what it is; an entry of
                            // a map has a key, an element of a list or of
                            // rich text has none (NFR-RELIABILITY-025).
                            let kind = root_kind(reader.string()?).ok_or(SkimError::Malformed)?;
                            if keyed != (kind == RootKind::Map) {
                                return Err(SkimError::Malformed);
                            }
                            in_root = Some(kind);
                            names_root = true;
                            Placement::Root(kind)
                        } else {
                            Placement::Parent(reader.id()?)
                        };
                        if keyed {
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
                    // Maps and lists hold plain values; rich text holds
                    // elements and texts. What was put there and deleted
                    // since may be either.
                    let kind = info & 0b1111;
                    let fits = match in_root {
                        None => true,
                        Some(RootKind::Text) => is_type || kind == CONTENT_DELETED,
                        Some(RootKind::Map | RootKind::List) => {
                            kind == CONTENT_ANY || kind == CONTENT_DELETED
                        }
                    };
                    if !fits {
                        return Err(SkimError::Malformed);
                    }
                    // An item placed by itself: nothing integrates it, and
                    // Yrs keeps it in a state it cannot encode (y-crdt #720).
                    let own = |(of, at): Id| of == client && at >= clock && at - clock < len;
                    let names_itself = match placement {
                        Placement::Root(_) => false,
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
    Ok(Read {
        ranges,
        types,
        names_root,
    })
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
                TYPE_XML_TEXT => {}
                TYPE_XML_ELEMENT => {
                    reader.string()?;
                }
                // Maps, lists, and plain texts are roots only, never
                // nested (DR-0058); hooks, sub-documents, weak links, and
                // undefined types are written by nothing.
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
                Placement::Root(_) => (None, None, false),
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

/// Where the shared types an update creates land (NFR-RELIABILITY-025). A
/// type placed in a root by name was checked as it was read, and one placed
/// in a type lies in rich text as that type does. One placed next to an
/// item lies wherever that item does: followed through the update's own
/// items, that is a root of the update, refused here unless it is rich
/// text, or an item of the document, returned for the caller to look up.
fn type_anchors(items: &[Item], created: &[usize]) -> Result<Vec<Id>, SkimError> {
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
    let mut anchors = Vec::new();
    for &index in created {
        let mut at = index;
        // No item is placed by itself, so a walk passes each item once.
        for _ in 0..=items.len() {
            match items[at].placement {
                Placement::Root(RootKind::Text) | Placement::Parent(_) => break,
                Placement::Root(RootKind::Map | RootKind::List) => {
                    return Err(SkimError::Malformed);
                }
                // An item takes the parent of the item on its left, or of
                // the one on its right when it has none.
                Placement::Beside(left, right) => {
                    let Some(beside) = left.or(right) else {
                        return Err(SkimError::Malformed);
                    };
                    let Some(next) = find(beside) else {
                        anchors.push(beside);
                        break;
                    };
                    at = next;
                }
            }
        }
    }
    anchors.sort_unstable();
    anchors.dedup();
    Ok(anchors)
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
        Any, Array, Doc, Map, ReadTxn, StateVector, Text, Transact, Update, Xml, XmlElementPrelim,
        XmlElementRef, XmlFragment, XmlTextPrelim,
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

    /// One item of client 1 at clock 0, placed in `root` (under `key` when
    /// it has one), with `content` after the item's header.
    fn item(kind: u8, root: &[u8], key: Option<&[u8]>, content: &[u8]) -> Vec<u8> {
        let mut bytes = vec![1, 1, 1, 0];
        bytes.push(if key.is_some() {
            kind | HAS_PARENT_SUB
        } else {
            kind
        });
        bytes.push(1);
        bytes.push(u8::try_from(root.len()).unwrap());
        bytes.extend_from_slice(root);
        if let Some(key) = key {
            bytes.push(u8::try_from(key.len()).unwrap());
            bytes.extend_from_slice(key);
        }
        bytes.extend_from_slice(content);
        bytes.push(0);
        bytes
    }

    /// One property whose value is `depth` lists, each holding the next.
    fn nested_value(depth: usize) -> Vec<u8> {
        let mut content = vec![1];
        for _ in 0..depth {
            content.extend([117, 1]);
        }
        content.push(126);
        item(CONTENT_ANY, b"map:properties", Some(b"k"), &content)
    }

    // NFR-RELIABILITY-022
    #[test]
    fn the_ranges_match_the_yrs_decoder_for_every_kind_of_content() {
        let doc = Doc::with_client_id(7);
        let map = doc.get_or_insert_map("map:properties");
        let order = doc.get_or_insert_array("list:display-order");
        let fragment = doc.get_or_insert_xml_fragment("text:page-body");
        let text = {
            let mut txn = doc.transact_mut();
            map.insert(&mut txn, "title", "Héllo 👩‍🚀");
            map.insert(&mut txn, "n", 5.5);
            map.insert(
                &mut txn,
                "nested",
                Any::from_json(r#"{"a":[1,{"b":null}],"c":"x","d":-70000}"#).unwrap(),
            );
            map.insert(&mut txn, "bytes", Any::Buffer(vec![1u8, 2, 3].into()));
            order.insert_range(&mut txn, 0, ["a", "b", "c"]);
            let paragraph = fragment.insert(&mut txn, 0, XmlElementPrelim::empty("paragraph"));
            paragraph.insert_attribute(&mut txn, "textAlign", "center");
            let text = paragraph.insert(&mut txn, 0, XmlTextPrelim::new("one 👩‍🚀 two"));
            text.format(
                &mut txn,
                0,
                3,
                [("bold".into(), Any::Bool(true))].into_iter().collect(),
            );
            text.insert_embed(&mut txn, 1, Any::from_json(r#"{"image":"x"}"#).unwrap());
            text
        };
        let before = doc.transact().state_vector();
        let first = state(&doc);
        {
            let mut txn = doc.transact_mut();
            // Offsets count bytes here: stay clear of the emoji.
            text.remove_range(&mut txn, 0, 2);
            order.remove(&mut txn, 0);
            map.remove(&mut txn, "n");
            text.insert(&mut txn, 0, "later");
        }
        let second = doc.transact().encode_state_as_update_v1(&before);
        // Garbage-collected ranges and deleted content.
        let third = state(&doc);
        // A merge leaves a skipped range between two of a client's blocks.
        let other = Doc::with_client_id(3);
        let body = other.get_or_insert_xml_fragment("text:page-body");
        let typed = body.insert(&mut other.transact_mut(), 0, XmlTextPrelim::new("abc"));
        let early = state(&other);
        let sv = other.transact().state_vector();
        typed.insert(&mut other.transact_mut(), 3, "def");
        typed.insert(&mut other.transact_mut(), 0, "ghi");
        let sv_later = other.transact().state_vector();
        typed.insert(&mut other.transact_mut(), 1, "jkl");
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
        // A paragraph and the text in it.
        assert_eq!(skim(&first).unwrap().new_type_depth, 2);
        assert_eq!(skim(&second).unwrap().new_type_depth, 0);
        assert_eq!(id_of(&ranges(&[0, 0]).unwrap()), None);
        assert_eq!(id_of(&ranges(&early).unwrap()).as_deref(), Some("3:0-4"));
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

    /// `depth` elements in rich text, each holding the next. With
    /// `by_sibling`, each also holds a text, and the next element is placed
    /// beside that text, so its parent is not named.
    fn nested_elements(depth: u32, by_sibling: bool) -> Vec<u8> {
        let doc = Doc::with_client_id(9);
        let root = doc.get_or_insert_xml_fragment("text:page-body");
        let mut txn = doc.transact_mut();
        let mut current: XmlElementRef = root.insert(&mut txn, 0, XmlElementPrelim::empty("list"));
        for _ in 1..depth {
            current = if by_sibling {
                current.insert(&mut txn, 0, XmlTextPrelim::new("x"));
                current.insert(&mut txn, 1, XmlElementPrelim::empty("list"))
            } else {
                current.insert(&mut txn, 0, XmlElementPrelim::empty("list"))
            };
        }
        drop(txn);
        state(&doc)
    }

    // DR-0068 (h), FR-CHECK-079: the labels root is a rich-text root like
    // any other, taken by its kind: `label` elements naming their entry,
    // each holding a `doc` of rich text.
    #[test]
    fn the_labels_root_is_taken_by_its_kind() {
        let doc = Doc::with_client_id(5);
        let labels = doc.get_or_insert_xml_fragment("text:labels");
        {
            let mut txn = doc.transact_mut();
            let label = labels.insert(&mut txn, 0, XmlElementPrelim::empty("label"));
            label.insert_attribute(&mut txn, "id", "e1");
            let body = label.insert(&mut txn, 0, XmlElementPrelim::empty("doc"));
            let paragraph = body.insert(&mut txn, 0, XmlElementPrelim::empty("p"));
            paragraph.insert(&mut txn, 0, XmlTextPrelim::new("Buy milk"));
        }
        let skimmed = skim(&state(&doc)).unwrap();
        assert_eq!(skimmed.new_type_depth, 4);
    }

    // NFR-RELIABILITY-022
    #[test]
    fn the_depth_of_new_types_is_counted_through_parents_and_siblings() {
        assert_eq!(skim(&nested_elements(1, false)).unwrap().new_type_depth, 1);
        assert_eq!(skim(&nested_elements(5, false)).unwrap().new_type_depth, 5);
        // The texts lie as deep as the element beside them.
        assert_eq!(skim(&nested_elements(4, true)).unwrap().new_type_depth, 4);
        assert_eq!(
            skim(&nested_elements(MAX_TYPE_DEPTH, false))
                .unwrap()
                .new_type_depth,
            MAX_TYPE_DEPTH
        );
        for by_sibling in [false, true] {
            assert_eq!(
                skim(&nested_elements(MAX_TYPE_DEPTH + 1, by_sibling)),
                Err(SkimError::TypesTooDeep)
            );
        }
        // Many types side by side are not deep.
        let doc = Doc::with_client_id(4);
        let fragment = doc.get_or_insert_xml_fragment("text:page-body");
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

    // NFR-RELIABILITY-025
    #[test]
    fn a_root_holds_only_what_its_name_says() {
        let value = [1, 126];
        let element = [CONTENT_TYPE, TYPE_XML_ELEMENT, 1, b'p'];
        // What the product writes.
        // Whatever follows the kind: the reader knows no root by name.
        for name in ["map:properties", "map:canvas-objects", "map:x"] {
            let named = skim(&item(CONTENT_ANY, name.as_bytes(), Some(b"k"), &value)).unwrap();
            assert!(named.names_root);
        }
        // A block's field (FR-COLLAB-038): its limits are the core's.
        assert!(
            skim(&item(
                CONTENT_ANY,
                b"map:fields",
                Some(b"block|label"),
                &value
            ))
            .is_ok()
        );
        assert!(skim(&item(CONTENT_ANY, b"list:x", None, &value)).is_ok());
        assert!(skim(&item(CONTENT_ANY, b"list:display-order", None, &value)).is_ok());
        assert!(skim(&item(CONTENT_TYPE, b"text:page-body", None, &element[1..])).is_ok());
        assert!(skim(&item(CONTENT_TYPE, b"text:x", None, &[TYPE_XML_TEXT])).is_ok());
        assert!(skim(&item(CONTENT_DELETED, b"map:properties", Some(b"k"), &[1])).is_ok());
        assert!(skim(&item(CONTENT_DELETED, b"text:x", None, &[3])).is_ok());

        let refused: [(&str, Vec<u8>); 16] = [
            (
                "a root of no known name",
                item(CONTENT_ANY, b"anything", None, &value),
            ),
            (
                "the same, keyed",
                item(CONTENT_ANY, b"anything", Some(b"k"), &value),
            ),
            (
                "rich text with no name",
                item(CONTENT_TYPE, b"text:", None, &[TYPE_XML_TEXT]),
            ),
            (
                "a map with no name",
                item(CONTENT_ANY, b"map:", Some(b"k"), &value),
            ),
            (
                "a list with no name",
                item(CONTENT_ANY, b"list:", None, &value),
            ),
            (
                "a kind nobody defined",
                item(CONTENT_ANY, b"set:x", Some(b"k"), &value),
            ),
            (
                "an element of a map",
                item(CONTENT_ANY, b"map:properties", None, &value),
            ),
            (
                "an entry of a list",
                item(CONTENT_ANY, b"list:display-order", Some(b"k"), &value),
            ),
            (
                "an entry of rich text",
                item(CONTENT_TYPE, b"text:x", Some(b"k"), &[TYPE_XML_TEXT]),
            ),
            (
                "a plain value in rich text",
                item(CONTENT_ANY, b"text:x", None, &value),
            ),
            (
                "a string in rich text's root",
                item(CONTENT_STRING, b"text:x", None, &[1, b'a']),
            ),
            (
                "a shared type in a map",
                item(
                    CONTENT_TYPE,
                    b"map:properties",
                    Some(b"k"),
                    &[TYPE_XML_TEXT],
                ),
            ),
            (
                "a shared type in a list",
                item(CONTENT_TYPE, b"list:display-order", None, &[TYPE_XML_TEXT]),
            ),
            ("a nested map", item(CONTENT_TYPE, b"text:x", None, &[1])),
            ("a nested list", item(CONTENT_TYPE, b"text:x", None, &[0])),
            (
                "a nested fragment",
                item(CONTENT_TYPE, b"text:x", None, &[4]),
            ),
        ];
        for (what, bytes) in refused {
            assert_eq!(skim(&bytes), Err(SkimError::Malformed), "{what}");
        }
        let mut long = b"text:".to_vec();
        long.resize(127, b'x');
        assert!(skim(&item(CONTENT_TYPE, &long, None, &[TYPE_XML_TEXT])).is_ok());
        // Two bytes more than the 127 above: one past the longest name.
        let mut bytes = vec![1, 1, 1, 0, CONTENT_TYPE, 1, 0x81, 0x01];
        bytes.extend_from_slice(&long);
        bytes.extend([b'x', b'x', TYPE_XML_TEXT, 0]);
        assert_eq!(skim(&bytes), Err(SkimError::Malformed));
    }

    // NFR-RELIABILITY-022
    #[test]
    fn content_nothing_writes_and_broken_bytes_are_refused() {
        // A sub-document (content 9) and a legacy hook type (type 5).
        assert_eq!(
            skim(&item(9, b"map:properties", Some(b"k"), &[1, b'g', 118, 0])),
            Err(SkimError::Malformed)
        );
        assert_eq!(
            skim(&item(CONTENT_TYPE, b"text:x", None, &[5])),
            Err(SkimError::Malformed)
        );
        // An item placed beside itself, and two placed beside each other.
        assert_eq!(
            skim(&[
                1,
                1,
                1,
                0,
                CONTENT_TYPE | HAS_ORIGIN,
                1,
                0,
                TYPE_XML_TEXT,
                0
            ]),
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
                TYPE_XML_TEXT,
                CONTENT_TYPE | HAS_ORIGIN,
                1,
                0,
                TYPE_XML_TEXT,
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
        let once = item(CONTENT_ANY, b"map:properties", Some(b"k"), &[1, 126]);
        let mut twice = vec![2];
        twice.extend_from_slice(&once[1..once.len() - 1]);
        twice.extend_from_slice(&once[1..]);
        assert!(skim(&once).is_ok());
        assert_eq!(skim(&twice), Err(SkimError::Malformed));
        // An integer of more bytes than a 64-bit one has: Yrs would shift
        // past its width reading it.
        let mut long_integer = vec![1, 125];
        long_integer.extend([0x80; 10]);
        long_integer.push(0);
        assert_eq!(
            skim(&item(
                CONTENT_ANY,
                b"map:properties",
                Some(b"k"),
                &long_integer
            )),
            Err(SkimError::Malformed)
        );
        // A string that is not UTF-8.
        assert_eq!(
            skim(&[
                1,
                1,
                1,
                0,
                CONTENT_STRING | HAS_ORIGIN,
                2,
                0,
                2,
                0xc3,
                0x28,
                0
            ]),
            Err(SkimError::Malformed)
        );
    }
}
