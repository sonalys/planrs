use std::collections::BTreeMap;
pub const MAX_VALUE_DEPTH: usize = 32;
pub const MAX_TYPE_DEPTH: u32 = 100;
pub const MAP_ROOT_PREFIX: &str = "map:";
pub const LIST_ROOT_PREFIX: &str = "list:";
pub const TEXT_ROOT_PREFIX: &str = "text:";
#[must_use]
pub fn is_text_root(name: &str) -> bool {
    root_kind(name) == Some(RootKind::Text)
}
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
    .find(|(prefix, _)| name.len() > prefix.len() && name.starts_with(prefix))
    .map(|(_, kind)| kind)
}
pub const MAX_ROOT_NAME_BYTES: usize = 128;
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SkimError {
    Malformed,
    ValueTooDeep,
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
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Skim {
    pub ranges: Ranges,
    pub new_type_depth: u32,
    pub names_root: bool,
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
pub type Ranges = BTreeMap<u64, (u32, u32)>;
const UNKNOWN: u32 = u32::MAX;
const OPEN: u32 = u32::MAX - 1;
#[derive(Clone, Copy)]
enum Placement {
    Root(RootKind),
    Parent(Id),
    Beside(Option<Id>, Option<Id>),
}
struct Item {
    client: u64,
    clock: u32,
    len: u32,
    placement: Placement,
}

struct Reader<'a> {
    bytes: &'a [u8],
    at: usize,
    open: Vec<(u64, bool)>,
}

impl<'a> Reader<'a> {
    fn new(bytes: &'a [u8]) -> Self {
        Self {
            bytes,
            at: 0,
            open: Vec::new(),
        }
    }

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
    fn skip_var_i64(&mut self) -> Result<(), SkimError> {
        if self.u8()? & 0b1000_0000 == 0 {
            return Ok(());
        }
        let mut len: u32 = 6;
        loop {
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

    fn short_var_i64_ok(&mut self) -> Result<bool, SkimError> {
        let first = self.u8()?;
        if first & 0b1000_0000 == 0 {
            return Ok(true);
        }
        let mut bytes = 1u32;
        let mut len: u32 = 6;
        loop {
            if len >= 64 {
                return Err(SkimError::Malformed);
            }
            let byte = self.u8()?;
            bytes += 1;
            len += 7;
            if byte < 0b1000_0000 {
                return Ok(bytes <= 7);
            }
            if len > 70 {
                return Err(SkimError::Malformed);
            }
        }
    }

    fn plain_any_value_ok(
        &mut self,
        max_bytes: Option<usize>,
        require_finite: bool,
        require_root_map: bool,
    ) -> Result<bool, SkimError> {
        self.open.clear();
        let mut size = 0usize;
        let mut ok = true;
        let mut first = true;
        loop {
            let tag = self.u8()?;
            if first {
                first = false;
                if require_root_map && tag != 118 {
                    ok = false;
                }
            }
            let own = match tag {
                127 | 126 | 121 | 120 => 8,
                125 => {
                    if !self.short_var_i64_ok()? {
                        ok = false;
                    }
                    8
                }
                124 => {
                    let bytes = self.take(4)?;
                    if require_finite
                        && !f32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]).is_finite()
                    {
                        ok = false;
                    }
                    8
                }
                123 => {
                    let bytes = self.take(8)?;
                    if require_finite
                        && !f64::from_be_bytes([
                            bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5], bytes[6],
                            bytes[7],
                        ])
                        .is_finite()
                    {
                        ok = false;
                    }
                    8
                }
                122 => {
                    self.take(8)?;
                    ok = false;
                    8
                }
                119 => self.string()?.len(),
                116 => self.buf()?.len(),
                tag @ (118 | 117) => {
                    let len = self.var_u64()?;
                    if self.open.len() == MAX_VALUE_DEPTH {
                        return Err(SkimError::ValueTooDeep);
                    }
                    self.open.push((len, tag == 118));
                    8
                }
                _ => return Err(SkimError::Malformed),
            };
            size = size.saturating_add(own);
            if max_bytes.is_some_and(|limit| size > limit) {
                ok = false;
            }
            loop {
                let Some((remaining, keyed)) = self.open.last_mut() else {
                    return Ok(ok);
                };
                if *remaining == 0 {
                    self.open.pop();
                    continue;
                }
                *remaining -= 1;
                if *keyed {
                    size = size.saturating_add(self.string()?.len());
                    if max_bytes.is_some_and(|limit| size > limit) {
                        ok = false;
                    }
                }
                break;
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
    fn value(&mut self) -> Result<(), SkimError> {
        self.open.clear();
        loop {
            match self.u8()? {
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
                    if self.open.len() == MAX_VALUE_DEPTH {
                        return Err(SkimError::ValueTooDeep);
                    }
                    self.open.push((len, tag == 118));
                }
                _ => return Err(SkimError::Malformed),
            }
            loop {
                let Some((remaining, keyed)) = self.open.last_mut() else {
                    return Ok(());
                };
                if *remaining == 0 {
                    self.open.pop();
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
pub fn skim_property_schema_versions(update: &[u8]) -> Result<Vec<(String, u64)>, SkimError> {
    let mut versions = BTreeMap::new();
    read_with_schema_versions(update, None, Some(&mut versions))?;
    Ok(versions.into_iter().collect())
}
pub fn ranges(update: &[u8]) -> Result<Ranges, SkimError> {
    Ok(read(update, None)?.ranges)
}
pub fn skim(update: &[u8]) -> Result<Skim, SkimError> {
    let mut items = Vec::new();
    let mut created = Vec::new();
    let Read {
        ranges,
        types,
        names_root,
    } = read(update, Some((&mut items, &mut created)))?;
    if types == 0 {
        return Ok(Skim {
            ranges,
            new_type_depth: 0,
            names_root,
            type_anchors: Vec::new(),
        });
    }
    let index = ItemIndex::new(&items);
    let (new_type_depth, type_anchors) = analyze_created_types(&index, &created)?;
    Ok(Skim {
        ranges,
        new_type_depth,
        names_root,
        type_anchors,
    })
}
struct Read {
    ranges: Ranges,
    types: usize,
    names_root: bool,
}

type Listing<'a> = (&'a mut Vec<Item>, &'a mut Vec<usize>);
fn read(update: &[u8], listing: Option<Listing<'_>>) -> Result<Read, SkimError> {
    read_with_schema_versions(update, listing, None)
}
fn read_with_schema_versions(
    update: &[u8],
    mut listing: Option<Listing<'_>>,
    mut schema_versions: Option<&mut BTreeMap<String, u64>>,
) -> Result<Read, SkimError> {
    let mut reader = Reader::new(update);
    let mut ranges = Ranges::new();
    let mut types = 0usize;
    let mut names_root = false;
    let mut first_section: Option<u64> = None;
    let mut sections = std::collections::BTreeSet::new();
    let clients = reader.var_u32()?;
    for _ in 0..clients {
        let blocks = reader.var_u32()?;
        let client = reader.var_u64()?;
        match first_section {
            None => first_section = Some(client),
            Some(first) if sections.is_empty() => {
                if first == client {
                    return Err(SkimError::Malformed);
                }
                sections.insert(first);
                sections.insert(client);
            }
            Some(_) => {
                if !sections.insert(client) {
                    return Err(SkimError::Malformed);
                }
            }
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
                    let mut root_name = None;
                    let mut sub_key = None;
                    let placement = if origin.is_none() && right_origin.is_none() {
                        let keyed = info & HAS_PARENT_SUB != 0;
                        let placement = if reader.var_u32()? == 1 {
                            let name = reader.string()?;
                            let kind = root_kind(name).ok_or(SkimError::Malformed)?;
                            if keyed != (kind == RootKind::Map) {
                                return Err(SkimError::Malformed);
                            }
                            in_root = Some(kind);
                            root_name = Some(name);
                            names_root = true;
                            Placement::Root(kind)
                        } else {
                            Placement::Parent(reader.id()?)
                        };
                        if keyed {
                            sub_key = Some(reader.string()?);
                        }
                        placement
                    } else {
                        Placement::Beside(origin, right_origin)
                    };
                    let (len, is_type) = content(&mut reader, info)?;
                    if is_type {
                        types += 1;
                    }
                    let kind = info & 0b1111;
                    if let Some(versions) = schema_versions.as_deref_mut()
                        && root_name == Some(crate::PROPERTY_SCHEMA_ROOT)
                        && kind == CONTENT_ANY
                        && let Some(key) = sub_key
                        && let Some((folder_key, version)) =
                            planrs_api::parse_property_schema_stamp(key)
                    {
                        versions
                            .entry(folder_key.to_owned())
                            .and_modify(|current| *current = (*current).max(version))
                            .or_insert(version);
                    }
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
    Ok(Read {
        ranges,
        types,
        names_root,
    })
}
fn content(reader: &mut Reader<'_>, info: u8) -> Result<(u32, bool), SkimError> {
    Ok(match info & 0b1111 {
        CONTENT_DELETED => (reader.var_u32()?, false),
        CONTENT_JSON => {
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
        _ => return Err(SkimError::Malformed),
    })
}
struct ItemIndex<'a> {
    items: &'a [Item],
    order: Option<Vec<usize>>,
}

impl<'a> ItemIndex<'a> {
    fn new(items: &'a [Item]) -> Self {
        let already_sorted = items
            .windows(2)
            .all(|pair| (pair[0].client, pair[0].clock) <= (pair[1].client, pair[1].clock));
        let order = if already_sorted {
            None
        } else {
            let mut order: Vec<usize> = (0..items.len()).collect();
            order.sort_unstable_by_key(|&index| (items[index].client, items[index].clock));
            Some(order)
        };
        Self { items, order }
    }

    fn find(&self, (client, clock): Id) -> Option<usize> {
        let index = match &self.order {
            None => {
                let after = self
                    .items
                    .partition_point(|item| (item.client, item.clock) <= (client, clock));
                after.checked_sub(1)?
            }
            Some(order) => {
                let after = order.partition_point(|&index| {
                    let item = &self.items[index];
                    (item.client, item.clock) <= (client, clock)
                });
                *order.get(after.checked_sub(1)?)?
            }
        };
        let item = &self.items[index];
        (item.client == client && clock - item.clock < item.len).then_some(index)
    }
}

#[derive(Clone, Copy)]
enum Anchor {
    None,
    External(Id),
    Invalid,
}

struct DepthFrame {
    pos: usize,
    first: Option<usize>,
    second: Option<usize>,
    below: bool,
    stage: u8,
}

fn resolve_frame(index: &ItemIndex<'_>, pos: usize) -> DepthFrame {
    let (first, second, below) = match index.items[pos].placement {
        Placement::Root(_) => (None, None, false),
        Placement::Parent(id) => (index.find(id), None, true),
        Placement::Beside(left, right) => (
            left.and_then(|id| index.find(id)),
            right.and_then(|id| index.find(id)),
            false,
        ),
    };
    DepthFrame {
        pos,
        first,
        second,
        below,
        stage: 0,
    }
}

fn analyze_created_types(
    index: &ItemIndex<'_>,
    created: &[usize],
) -> Result<(u32, Vec<Id>), SkimError> {
    let items = index.items;
    let mut makes_type = vec![false; items.len()];
    for &idx in created {
        makes_type[idx] = true;
    }
    let mut inside = vec![UNKNOWN; items.len()];
    let mut anchor = vec![Anchor::None; items.len()];
    let mut deepest = 0u32;
    let mut stack: Vec<DepthFrame> = Vec::new();
    for &start in created {
        if inside[start] != UNKNOWN {
            continue;
        }
        inside[start] = OPEN;
        stack.push(resolve_frame(index, start));
        while let Some(frame) = stack.last_mut() {
            if frame.stage == 0 {
                frame.stage = 1;
                if let Some(dependency) = frame.first {
                    match inside[dependency] {
                        UNKNOWN => {
                            inside[dependency] = OPEN;
                            stack.push(resolve_frame(index, dependency));
                            continue;
                        }
                        OPEN => return Err(SkimError::Malformed),
                        _ => {}
                    }
                }
            }
            if frame.stage == 1 {
                frame.stage = 2;
                if let Some(dependency) = frame.second {
                    match inside[dependency] {
                        UNKNOWN => {
                            inside[dependency] = OPEN;
                            stack.push(resolve_frame(index, dependency));
                            continue;
                        }
                        OPEN => return Err(SkimError::Malformed),
                        _ => {}
                    }
                }
            }
            let pos = frame.pos;
            let first = frame.first;
            let second = frame.second;
            let below = frame.below;
            stack.pop();
            let mut depth = 0u32;
            for dependency in [first, second].into_iter().flatten() {
                let known = inside[dependency];
                depth = depth.max(if below { known + 1 } else { known });
            }
            inside[pos] = depth;
            anchor[pos] = match items[pos].placement {
                Placement::Root(RootKind::Text) | Placement::Parent(_) => Anchor::None,
                Placement::Root(RootKind::Map | RootKind::List) => Anchor::Invalid,
                Placement::Beside(left, right) => {
                    if let Some(id) = left {
                        match first {
                            Some(dep) => anchor[dep],
                            None => Anchor::External(id),
                        }
                    } else if let Some(id) = right {
                        match second {
                            Some(dep) => anchor[dep],
                            None => Anchor::External(id),
                        }
                    } else {
                        Anchor::Invalid
                    }
                }
            };
            if makes_type[pos] {
                deepest = deepest.max(depth + 1);
                if deepest > MAX_TYPE_DEPTH {
                    return Err(SkimError::TypesTooDeep);
                }
            }
        }
    }
    let mut anchors = Vec::new();
    for &idx in created {
        match anchor[idx] {
            Anchor::None => {}
            Anchor::External(id) => {
                if anchors.last() != Some(&id) {
                    anchors.push(id);
                }
            }
            Anchor::Invalid => return Err(SkimError::Malformed),
        }
    }
    anchors.sort_unstable();
    anchors.dedup();
    Ok((deepest, anchors))
}
#[derive(Clone, Copy, PartialEq, Eq)]
enum SafeRoot {
    Fields,
    Properties,
    Automations,
    AutomationTraces,
    References,
    Mentions,
    Commenters,
    OtherPlainMap,
    Text,
}

fn classify_safe_root(name: &str) -> Option<SafeRoot> {
    if name == crate::FIELDS_ROOT {
        Some(SafeRoot::Fields)
    } else if name == crate::PROPERTIES_ROOT {
        Some(SafeRoot::Properties)
    } else if name == crate::AUTOMATIONS_ROOT {
        Some(SafeRoot::Automations)
    } else if name == crate::AUTOMATION_TRACES_ROOT {
        Some(SafeRoot::AutomationTraces)
    } else if name == crate::REFERENCES_ROOT {
        Some(SafeRoot::References)
    } else if name == crate::MENTIONS_ROOT {
        Some(SafeRoot::Mentions)
    } else if name == crate::COMMENTERS_ROOT {
        Some(SafeRoot::Commenters)
    } else if matches!(
        name,
        crate::BLOCK_PARENTS_ROOT | crate::PROPERTY_SCHEMA_ROOT | crate::PROPERTY_NAMES_ROOT
    ) {
        Some(SafeRoot::OtherPlainMap)
    } else if is_text_root(name) {
        Some(SafeRoot::Text)
    } else {
        None
    }
}

fn root_of_id<T: yrs::ReadTxn>(txn: &T, id: Id) -> Option<SafeRoot> {
    let yrs_id = yrs::ID::new(yrs::block::ClientID::new(id.0), id.1);
    let place = yrs::StickyIndex::from_id(yrs_id, yrs::Assoc::After).get_offset(txn)?;
    let yrs::branch::BranchID::Root(name) = place.branch.id() else {
        return None;
    };
    classify_safe_root(&name)
}

pub(crate) fn can_apply_without_backup(
    doc: &yrs::Doc,
    fields: &yrs::MapRef,
    update: &[u8],
    decoded: &yrs::Update,
) -> bool {
    use yrs::{Map as _, ReadTxn as _, Transact as _};
    let txn = doc.transact();
    if txn.has_missing_updates() {
        return false;
    }
    let mut reader = Reader::new(update);
    let Ok(clients) = reader.var_u32() else {
        return false;
    };
    let mut new_fields = 0usize;
    let mut new_references = 0usize;
    let mut new_mentions = 0usize;
    let mut new_commenters = 0usize;
    let mut inserted_ranges: Vec<(u64, u32, u32)> = Vec::new();
    for _ in 0..clients {
        let (Ok(blocks), Ok(client), Ok(mut clock)) =
            (reader.var_u32(), reader.var_u64(), reader.var_u32())
        else {
            return false;
        };
        for _ in 0..blocks {
            let Ok(info) = reader.u8() else {
                return false;
            };
            let len = match info {
                BLOCK_SKIP | BLOCK_GC => {
                    let Ok(len) = reader.var_u32() else {
                        return false;
                    };
                    if len == 0 {
                        return false;
                    }
                    len
                }
                info => {
                    let Ok(origin) = (info & HAS_ORIGIN != 0).then(|| reader.id()).transpose()
                    else {
                        return false;
                    };
                    let Ok(right_origin) = (info & HAS_RIGHT_ORIGIN != 0)
                        .then(|| reader.id())
                        .transpose()
                    else {
                        return false;
                    };
                    let (safe_root, is_new_root_key, sub_key) =
                        if origin.is_none() && right_origin.is_none() {
                            let keyed = info & HAS_PARENT_SUB != 0;
                            let Ok(parent_kind) = reader.var_u32() else {
                                return false;
                            };
                            if parent_kind != 1 {
                                return false;
                            }
                            let Ok(name) = reader.string() else {
                                return false;
                            };
                            let Some(kind) = root_kind(name) else {
                                return false;
                            };
                            if keyed != (kind == RootKind::Map) {
                                return false;
                            }
                            let sub_key = if keyed {
                                let Ok(key) = reader.string() else {
                                    return false;
                                };
                                Some(key)
                            } else {
                                None
                            };
                            let Some(safe) = classify_safe_root(name) else {
                                return false;
                            };
                            if safe == SafeRoot::Text
                                && name != crate::BODY_ROOT
                                && name != crate::LABELS_ROOT
                            {
                                return false;
                            }
                            (safe, true, sub_key)
                        } else {
                            if info & HAS_PARENT_SUB != 0 {
                                return false;
                            }
                            let origin_root = origin.map(|id| root_of_id(&txn, id));
                            let right_root = right_origin.map(|id| root_of_id(&txn, id));
                            let safe = match (origin_root, right_root) {
                                (Some(Some(a)), None) => a,
                                (None, Some(Some(b))) => b,
                                (Some(Some(a)), Some(Some(b))) if a == b => a,
                                _ => return false,
                            };
                            (safe, false, None)
                        };
                    let content_kind = info & 0b1111;
                    let len = match safe_root {
                        SafeRoot::Fields => {
                            if is_new_root_key {
                                let Some(key) = sub_key else {
                                    return false;
                                };
                                if crate::blocks::split_field_key(key).is_none() {
                                    return false;
                                }
                            }
                            match content_kind {
                                CONTENT_DELETED => {
                                    let Ok(len) = reader.var_u32() else {
                                        return false;
                                    };
                                    len
                                }
                                CONTENT_ANY => {
                                    let Ok(count) = reader.var_u32() else {
                                        return false;
                                    };
                                    if count != 1 {
                                        return false;
                                    }
                                    new_fields += 1;
                                    match reader.plain_any_value_ok(
                                        Some(crate::MAX_FIELD_BYTES),
                                        true,
                                        false,
                                    ) {
                                        Ok(true) => count,
                                        _ => return false,
                                    }
                                }
                                _ => return false,
                            }
                        }
                        SafeRoot::Properties => {
                            if is_new_root_key {
                                let Some(key) = sub_key else {
                                    return false;
                                };
                                if crate::STRUCTURAL_PROPERTY_KEYS.contains(&key) {
                                    return false;
                                }
                            }
                            match content_kind {
                                CONTENT_DELETED => {
                                    let Ok(len) = reader.var_u32() else {
                                        return false;
                                    };
                                    len
                                }
                                CONTENT_ANY => {
                                    let Ok(count) = reader.var_u32() else {
                                        return false;
                                    };
                                    if count != 1 {
                                        return false;
                                    }
                                    match reader.plain_any_value_ok(None, false, false) {
                                        Ok(true) => count,
                                        _ => return false,
                                    }
                                }
                                _ => return false,
                            }
                        }
                        SafeRoot::Automations | SafeRoot::AutomationTraces => {
                            if is_new_root_key {
                                let Some(key) = sub_key else {
                                    return false;
                                };
                                if key.is_empty() || key.len() > crate::MAX_AUTOMATION_KEY_BYTES {
                                    return false;
                                }
                            }
                            let is_automation = safe_root == SafeRoot::Automations;
                            let max_bytes = if is_automation {
                                crate::MAX_AUTOMATION_ENTRY_BYTES
                            } else {
                                crate::MAX_AUTOMATION_TRACE_ENTRY_BYTES
                            };
                            match content_kind {
                                CONTENT_DELETED => {
                                    let Ok(len) = reader.var_u32() else {
                                        return false;
                                    };
                                    len
                                }
                                CONTENT_ANY => {
                                    let Ok(count) = reader.var_u32() else {
                                        return false;
                                    };
                                    if count != 1 {
                                        return false;
                                    }
                                    match reader.plain_any_value_ok(
                                        Some(max_bytes),
                                        true,
                                        is_automation,
                                    ) {
                                        Ok(true) => count,
                                        _ => return false,
                                    }
                                }
                                _ => return false,
                            }
                        }
                        SafeRoot::References
                        | SafeRoot::Mentions
                        | SafeRoot::Commenters
                        | SafeRoot::OtherPlainMap => match content_kind {
                            CONTENT_DELETED => {
                                let Ok(len) = reader.var_u32() else {
                                    return false;
                                };
                                len
                            }
                            CONTENT_ANY => {
                                let Ok(count) = reader.var_u32() else {
                                    return false;
                                };
                                if count != 1 {
                                    return false;
                                }
                                match safe_root {
                                    SafeRoot::References => new_references += 1,
                                    SafeRoot::Mentions => new_mentions += 1,
                                    SafeRoot::Commenters => new_commenters += 1,
                                    _ => {}
                                }
                                if reader.value().is_err() {
                                    return false;
                                }
                                count
                            }
                            _ => return false,
                        },
                        SafeRoot::Text => match content(&mut reader, info) {
                            Ok((len, is_type)) => {
                                if is_new_root_key && !is_type && content_kind != CONTENT_DELETED {
                                    return false;
                                }
                                len
                            }
                            Err(_) => return false,
                        },
                    };
                    if let Some(end) = clock.checked_add(len) {
                        if len > 0 {
                            inserted_ranges.push((client, clock, end));
                        }
                    } else {
                        return false;
                    }
                    len
                }
            };
            let Some(end) = clock.checked_add(len) else {
                return false;
            };
            clock = end;
        }
    }
    if new_fields > 0
        && (fields.len(&txn) as usize).saturating_add(new_fields) > crate::MAX_BLOCK_FIELDS
    {
        return false;
    }
    for (added, root_name) in [
        (new_references, crate::REFERENCES_ROOT),
        (new_mentions, crate::MENTIONS_ROOT),
        (new_commenters, crate::COMMENTERS_ROOT),
    ] {
        if added > 0
            && txn
                .get_map(root_name)
                .map_or(0, |map| map.len(&txn) as usize)
                .saturating_add(added)
                > crate::MAX_REFERENCES
        {
            return false;
        }
    }
    for (client, ranges) in decoded.delete_set().iter() {
        let client_id = client.get();
        for range in ranges.iter() {
            if range.end.saturating_sub(range.start) > 16 {
                return false;
            }
            for clock in range.start..range.end {
                let in_update = inserted_ranges
                    .iter()
                    .any(|&(c, start, end)| c == client_id && clock >= start && clock < end);
                if !in_update && root_of_id(&txn, (client_id, clock)).is_none() {
                    return false;
                }
            }
        }
    }
    true
}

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
    fn nested_value(depth: usize) -> Vec<u8> {
        let mut content = vec![1];
        for _ in 0..depth {
            content.extend([117, 1]);
        }
        content.push(126);
        item(CONTENT_ANY, b"map:properties", Some(b"k"), &content)
    }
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
            text.remove_range(&mut txn, 0, 2);
            order.remove(&mut txn, 0);
            map.remove(&mut txn, "n");
            text.insert(&mut txn, 0, "later");
        }
        let second = doc.transact().encode_state_as_update_v1(&before);
        let third = state(&doc);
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
        assert_eq!(skim(&first).unwrap().new_type_depth, 2);
        assert_eq!(skim(&second).unwrap().new_type_depth, 0);
        assert_eq!(id_of(&ranges(&[0, 0]).unwrap()), None);
        assert_eq!(id_of(&ranges(&early).unwrap()).as_deref(), Some("3:0-4"));
        assert_eq!(ranges(&first).unwrap(), skim(&first).unwrap().ranges);
    }
    #[test]
    fn a_value_nested_too_deep_is_refused_without_recursion() {
        let allowed = nested_value(MAX_VALUE_DEPTH);
        assert!(skim(&allowed).is_ok());
        assert_eq!(yrs_ranges(&allowed), skim(&allowed).unwrap().ranges);
        assert_eq!(
            skim(&nested_value(MAX_VALUE_DEPTH + 1)),
            Err(SkimError::ValueTooDeep)
        );
        assert_eq!(skim(&nested_value(2_000_000)), Err(SkimError::ValueTooDeep));
    }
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
    #[test]
    fn the_depth_of_new_types_is_counted_through_parents_and_siblings() {
        assert_eq!(skim(&nested_elements(1, false)).unwrap().new_type_depth, 1);
        assert_eq!(skim(&nested_elements(5, false)).unwrap().new_type_depth, 5);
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
    #[test]
    fn a_root_holds_only_what_its_name_says() {
        let value = [1, 126];
        let element = [CONTENT_TYPE, TYPE_XML_ELEMENT, 1, b'p'];
        for name in ["map:properties", "map:canvas-objects", "map:x"] {
            let named = skim(&item(CONTENT_ANY, name.as_bytes(), Some(b"k"), &value)).unwrap();
            assert!(named.names_root);
        }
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
        let mut bytes = vec![1, 1, 1, 0, CONTENT_TYPE, 1, 0x81, 0x01];
        bytes.extend_from_slice(&long);
        bytes.extend([b'x', b'x', TYPE_XML_TEXT, 0]);
        assert_eq!(skim(&bytes), Err(SkimError::Malformed));
    }
    #[test]
    fn content_nothing_writes_and_broken_bytes_are_refused() {
        assert_eq!(
            skim(&item(9, b"map:properties", Some(b"k"), &[1, b'g', 118, 0])),
            Err(SkimError::Malformed)
        );
        assert_eq!(
            skim(&item(CONTENT_TYPE, b"text:x", None, &[5])),
            Err(SkimError::Malformed)
        );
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
        let once = item(CONTENT_ANY, b"map:properties", Some(b"k"), &[1, 126]);
        let mut twice = vec![2];
        twice.extend_from_slice(&once[1..once.len() - 1]);
        twice.extend_from_slice(&once[1..]);
        assert!(skim(&once).is_ok());
        assert_eq!(skim(&twice), Err(SkimError::Malformed));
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
    #[test]
    fn large_sibling_paste_resolves_single_external_anchor_in_linear_dfs() {
        let doc = Doc::with_client_id(11);
        let fragment = doc.get_or_insert_xml_fragment("text:page-body");
        {
            let mut txn = doc.transact_mut();
            let first = fragment.insert(&mut txn, 0, XmlElementPrelim::empty("paragraph"));
            first.insert(&mut txn, 0, XmlTextPrelim::new("seed"));
        }
        let sv = doc.transact().state_vector();
        {
            let mut txn = doc.transact_mut();
            for index in 1..=1000 {
                let paragraph =
                    fragment.insert(&mut txn, index, XmlElementPrelim::empty("paragraph"));
                paragraph.insert(&mut txn, 0, XmlTextPrelim::new("pasted"));
            }
        }
        let paste = doc.transact().encode_state_as_update_v1(&sv);
        let skimmed = skim(&paste).unwrap();
        assert_eq!(skimmed.new_type_depth, 2);
        assert_eq!(skimmed.type_anchors, vec![(11, 0)]);
    }
    #[test]
    fn type_anchored_beside_map_root_is_refused() {
        let mut bytes = vec![1, 2, 1, 0, CONTENT_ANY | HAS_PARENT_SUB, 1, 14];
        bytes.extend_from_slice(b"map:properties");
        bytes.extend_from_slice(&[1, b'k', 1, 126]);
        bytes.extend_from_slice(&[CONTENT_TYPE | HAS_ORIGIN, 1, 0, TYPE_XML_TEXT, 0]);
        assert_eq!(skim(&bytes), Err(SkimError::Malformed));
    }
    #[test]
    fn trace_fast_path_accepts_long_durations_and_rejects_bigints() {
        let mut peer = crate::CrdtDocument::with_client_id(1);
        let trace = planrs_automation::AutomationTrace {
            v: planrs_automation::TRACE_SCHEMA_VERSION,
            run_id: "r1".to_owned(),
            automation_id: "a1".to_owned(),
            origin: planrs_automation::TraceOrigin::Client,
            trigger_kind: planrs_automation::TraceTriggerKind::Change,
            status: planrs_automation::TraceStatus::Ran,
            started_at: 1_700_000_000_000,
            duration_us: 200_000_000,
            error: None,
            truncated: false,
            steps: Vec::new(),
        };
        peer.record_automation_trace("a1", &trace).unwrap();
        let trace_bytes = peer.encode_state();
        let trace_decoded = Update::decode_v1(&trace_bytes).unwrap();
        let doc = crate::CrdtDocument::with_client_id(2);
        assert!(can_apply_without_backup(
            &doc.doc,
            &doc.fields,
            &trace_bytes,
            &trace_decoded
        ));

        let bigint_peer = Doc::with_client_id(3);
        bigint_peer
            .get_or_insert_map(crate::AUTOMATION_TRACES_ROOT)
            .insert(
                &mut bigint_peer.transact_mut(),
                "a1|big",
                Any::Number(yrs::Number::Int(9_007_199_254_740_993)),
            );
        let bigint_bytes = bigint_peer
            .transact()
            .encode_state_as_update_v1(&StateVector::default());
        let bigint_decoded = Update::decode_v1(&bigint_bytes).unwrap();
        assert!(!can_apply_without_backup(
            &doc.doc,
            &doc.fields,
            &bigint_bytes,
            &bigint_decoded
        ));

        let eight_byte_varint = item(
            CONTENT_ANY,
            crate::AUTOMATION_TRACES_ROOT.as_bytes(),
            Some(b"a1|v8"),
            &[1, 125, 0x81, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x01],
        );
        let eight_decoded = Update::decode_v1(&eight_byte_varint).unwrap();
        assert!(!can_apply_without_backup(
            &doc.doc,
            &doc.fields,
            &eight_byte_varint,
            &eight_decoded
        ));
    }
}
