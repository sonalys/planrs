use rhai::{AST, Dynamic, Engine, ImmutableString, Scope};
use serde_json::Value;
use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, BTreeSet, HashMap};

use crate::dsl::Type;
pub const MAX_OPERATIONS: u64 = 100_000;
pub const MAX_RUN_OPERATIONS: u64 = 1_000_000;
pub(crate) const MAX_EXPRESSION_DEPTH: usize = 32;
pub(crate) const MAX_STRING_BYTES: usize = 16 * 1024;
pub(crate) const MAX_ARRAY_LENGTH: usize = 1_000;
pub(crate) const MAX_MAP_KEYS: usize = 256;
pub(crate) const MAX_CALL_LEVELS: usize = 16;
pub(crate) const NOW: &str = "now";
pub(crate) const TODAY: &str = "today";
pub(crate) const TRIGGER: &str = "trigger";
pub(crate) const OLD: &str = "old";
pub(crate) const OLD_OF: &str = "__old_of";
pub(crate) const TEMPLATE_USER: &str = "__template_user";
pub(crate) const TEMPLATE_RICH: &str = "__template_rich";
const MENTION_START: char = '\u{001e}';
const MENTION_SEP: char = '\u{001f}';
const MAX_RICH_TEMPLATES: usize = 256;
pub(crate) fn change_name(call: &str, value: &str) -> String {
    format!("__{call}_{value}")
}
pub(crate) const TIME: &str = "time";
const DISABLED_SYMBOLS: [&str; 9] = [
    "eval",
    "print",
    "debug",
    "Fn",
    "call",
    "curry",
    "import",
    "export",
    "is_def_fn",
];

const AST_CACHE_MAX: usize = 512;

struct AstCacheEntry {
    expression: String,
    scope_names: Vec<String>,
    ast: AST,
}

thread_local! {
    static OLDS: RefCell<Vec<Dynamic>> = const { RefCell::new(Vec::new()) };
    static ENGINE: Engine = build_engine();
    static AST_CACHE: RefCell<HashMap<u64, AstCacheEntry>> = RefCell::new(HashMap::new());
    static BUDGET: Cell<u64> = const { Cell::new(u64::MAX) };
    static LEFT: Cell<u64> = const { Cell::new(MAX_OPERATIONS) };
    static USER_NAMES: RefCell<BTreeMap<String, String>> = const { RefCell::new(BTreeMap::new()) };
    static GROUP_MEMBERS: RefCell<BTreeMap<String, Vec<String>>> = const { RefCell::new(BTreeMap::new()) };
    static RICH_TEMPLATES: RefCell<HashMap<String, String>> = RefCell::new(HashMap::new());
}
const OVER_BUDGET: &str = "the run takes too many operations";
const OVER_LIMIT: &str = "the expression takes too many operations";
pub(crate) fn warm_engine() {
    ENGINE.with(|_| {});
}
pub(crate) fn start_expression() {
    LEFT.set(MAX_OPERATIONS);
}
pub(crate) fn charge(operations: usize) -> Result<(), Box<rhai::EvalAltResult>> {
    let operations = u64::try_from(operations).unwrap_or(u64::MAX);
    let (left, budget) = (LEFT.get(), BUDGET.get());
    let why = if left < operations {
        LEFT.set(0);
        OVER_LIMIT
    } else if budget < operations {
        BUDGET.set(0);
        OVER_BUDGET
    } else {
        LEFT.set(left - operations);
        BUDGET.set(budget - operations);
        return Ok(());
    };
    Err(Box::new(rhai::EvalAltResult::ErrorTerminated(
        Dynamic::from(why),
        rhai::Position::NONE,
    )))
}
#[cfg(test)]
pub(crate) fn operations_left() -> u64 {
    LEFT.get()
}
pub fn with_user_names<T>(users: &BTreeMap<String, String>, body: impl FnOnce() -> T) -> T {
    struct Restore(BTreeMap<String, String>);
    impl Drop for Restore {
        fn drop(&mut self) {
            USER_NAMES.replace(std::mem::take(&mut self.0));
        }
    }
    let mut normalized = BTreeMap::new();
    for (id, name) in users {
        let trimmed = name.trim();
        if trimmed.is_empty() {
            continue;
        }
        let key = crate::poll_deadline::normalize_uuid(id)
            .unwrap_or_else(|| id.trim().to_ascii_lowercase());
        if !key.is_empty() {
            normalized.insert(key, trimmed.to_owned());
        }
    }
    let _restore = Restore(USER_NAMES.replace(normalized));
    body()
}
pub fn with_group_members<T>(
    groups: &BTreeMap<String, Vec<String>>,
    body: impl FnOnce() -> T,
) -> T {
    struct Restore(BTreeMap<String, Vec<String>>);
    impl Drop for Restore {
        fn drop(&mut self) {
            GROUP_MEMBERS.replace(std::mem::take(&mut self.0));
        }
    }
    let mut normalized = BTreeMap::new();
    for (name, ids) in groups {
        let key = name.trim().to_ascii_lowercase();
        if key.is_empty() {
            continue;
        }
        let mut seen = BTreeSet::new();
        let mut members = Vec::new();
        for raw in ids {
            if let Some(id) = crate::poll_deadline::normalize_uuid(raw)
                && seen.insert(id.clone())
            {
                members.push(id);
            }
        }
        normalized.insert(key, members);
    }
    let _restore = Restore(GROUP_MEMBERS.replace(normalized));
    body()
}
pub(crate) fn group_member_ids(name: &str) -> Vec<String> {
    let normalized = name.trim().to_ascii_lowercase();
    let key = if normalized == "all" {
        "member"
    } else {
        normalized.as_str()
    };
    GROUP_MEMBERS.with_borrow(|groups| groups.get(key).cloned().unwrap_or_default())
}
pub(crate) fn with_rich_templates<T>(body: impl FnOnce() -> T) -> T {
    struct Restore(HashMap<String, String>);
    impl Drop for Restore {
        fn drop(&mut self) {
            RICH_TEMPLATES.replace(std::mem::take(&mut self.0));
        }
    }
    let _restore = Restore(RICH_TEMPLATES.replace(HashMap::new()));
    body()
}
pub(crate) fn run_budget<T>(body: impl FnOnce() -> T) -> T {
    struct Restore(u64);
    impl Drop for Restore {
        fn drop(&mut self) {
            BUDGET.set(self.0);
        }
    }
    let _restore = Restore(BUDGET.replace(MAX_RUN_OPERATIONS));
    with_rich_templates(body)
}
pub(crate) enum TemplateSegment<'a> {
    Text(&'a str),
    Mention { id: &'a str, name: &'a str },
}
fn parse_template_segments(raw: &str) -> Vec<TemplateSegment<'_>> {
    let mut segments = Vec::new();
    let mut rest = raw;
    while let Some(start) = rest.find(MENTION_START) {
        if start > 0 {
            segments.push(TemplateSegment::Text(&rest[..start]));
        }
        let after_start = &rest[start + MENTION_START.len_utf8()..];
        let Some(end) = after_start.find(MENTION_START) else {
            segments.push(TemplateSegment::Text(&rest[start..]));
            return segments;
        };
        let inside = &after_start[..end];
        if let Some((id, name)) = inside.split_once(MENTION_SEP)
            && !name.is_empty()
            && crate::poll_deadline::normalize_uuid(id).as_deref() == Some(id)
        {
            segments.push(TemplateSegment::Mention { id, name });
        } else {
            segments.push(TemplateSegment::Text(
                &rest[start..start + MENTION_START.len_utf8() + end + MENTION_START.len_utf8()],
            ));
        }
        rest = &after_start[end + MENTION_START.len_utf8()..];
    }
    if !rest.is_empty() {
        segments.push(TemplateSegment::Text(rest));
    }
    segments
}
fn clean_mention_label(raw: &str) -> String {
    raw.chars()
        .filter(|&c| c != MENTION_START && c != MENTION_SEP && c != '\0')
        .collect()
}
fn format_template_user(value: &Dynamic) -> ImmutableString {
    if value.is_unit() {
        return ImmutableString::new();
    }
    let raw = if let Some(text) = value.clone().try_cast::<ImmutableString>() {
        text.to_string()
    } else {
        value.to_string()
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return ImmutableString::new();
    }
    if let Some(id) = crate::poll_deadline::normalize_uuid(trimmed) {
        let looked_up = USER_NAMES.with_borrow(|names| names.get(&id).cloned());
        let name = looked_up
            .as_deref()
            .map(clean_mention_label)
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| id.clone());
        return format!("{MENTION_START}{id}{MENTION_SEP}{name}{MENTION_START}").into();
    }
    raw.into()
}
fn finalize_template_rich(raw: &str) -> ImmutableString {
    if !raw.contains(MENTION_START) {
        return raw.into();
    }
    let segments = parse_template_segments(raw);
    let mut plain = String::with_capacity(raw.len());
    let mut has_mention = false;
    for segment in &segments {
        match segment {
            TemplateSegment::Text(text) => plain.push_str(text),
            TemplateSegment::Mention { name, .. } => {
                has_mention = true;
                plain.push_str(name);
            }
        }
    }
    if has_mention {
        RICH_TEMPLATES.with_borrow_mut(|map| {
            if map.len() < MAX_RICH_TEMPLATES || map.contains_key(&plain) {
                map.insert(plain.clone(), raw.to_owned());
            }
        });
    }
    plain.into()
}
pub(crate) fn rich_template_for(plain: &str) -> Option<String> {
    RICH_TEMPLATES.with_borrow(|map| map.get(plain).cloned())
}
fn escape_html(input: &str, out: &mut String) {
    for ch in input.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(ch),
        }
    }
}
pub(crate) fn template_to_comment_html(marked: &str) -> Option<String> {
    let mut segments = parse_template_segments(marked);
    if !segments
        .iter()
        .any(|seg| matches!(seg, TemplateSegment::Mention { .. }))
    {
        return None;
    }
    if let Some(TemplateSegment::Text(first)) = segments.first_mut() {
        *first = first.trim_start();
    }
    if let Some(TemplateSegment::Text(last)) = segments.last_mut() {
        *last = last.trim_end();
    }
    let mut paragraphs: Vec<Vec<TemplateSegment<'_>>> = vec![Vec::new()];
    for segment in segments {
        match segment {
            TemplateSegment::Text(text) => {
                for (index, part) in text.split('\n').enumerate() {
                    if index > 0 {
                        paragraphs.push(Vec::new());
                    }
                    if !part.is_empty()
                        && let Some(line) = paragraphs.last_mut()
                    {
                        line.push(TemplateSegment::Text(part));
                    }
                }
            }
            mention @ TemplateSegment::Mention { .. } => {
                if let Some(line) = paragraphs.last_mut() {
                    line.push(mention);
                }
            }
        }
    }
    let mut html = String::new();
    for line in paragraphs {
        html.push_str("<p>");
        for segment in line {
            match segment {
                TemplateSegment::Text(text) => escape_html(text, &mut html),
                TemplateSegment::Mention { id, name } => {
                    html.push_str(r#"<span class="user-mention" data-user-id=""#);
                    html.push_str(id);
                    html.push_str(r#"">"#);
                    html.push('@');
                    escape_html(name, &mut html);
                    html.push_str("</span>");
                }
            }
        }
        html.push_str("</p>");
    }
    Some(html)
}
pub(crate) fn template_to_richtext_xml(marked: &str) -> Option<String> {
    let segments = parse_template_segments(marked);
    if !segments
        .iter()
        .any(|seg| matches!(seg, TemplateSegment::Mention { .. }))
    {
        return None;
    }
    let mut paragraphs: Vec<Vec<planrs_richtext::Node>> = vec![Vec::new()];
    for segment in segments {
        match segment {
            TemplateSegment::Text(text) => {
                for (index, part) in text.split('\n').enumerate() {
                    if index > 0 {
                        paragraphs.push(Vec::new());
                    }
                    if !part.is_empty()
                        && let Some(line) = paragraphs.last_mut()
                    {
                        line.push(planrs_richtext::Node::text(part));
                    }
                }
            }
            TemplateSegment::Mention { id, name } => {
                if let Some(line) = paragraphs.last_mut() {
                    let mut attrs = planrs_richtext::Attrs::new();
                    attrs.insert("user".to_owned(), Value::String(id.to_owned()));
                    attrs.insert("label".to_owned(), Value::String(name.to_owned()));
                    line.push(planrs_richtext::Node::element("mention", attrs, Vec::new()));
                }
            }
        }
    }
    let nodes: Vec<planrs_richtext::Node> = paragraphs
        .into_iter()
        .map(|children| {
            planrs_richtext::Node::element("p", planrs_richtext::Attrs::new(), children)
        })
        .collect();
    let conformed = planrs_richtext::conform(&nodes);
    Some(planrs_richtext::serialize(&conformed))
}
#[must_use]
pub fn extract_comment_mention_ids(html: &str) -> Vec<String> {
    const ATTR: &str = "data-user-id=";
    if !html.contains(ATTR) {
        return Vec::new();
    }
    let mut ids = BTreeSet::new();
    let mut rest = html;
    while let Some(pos) = rest.find(ATTR) {
        let after = &rest[pos + ATTR.len()..];
        let Some(quote) = after.as_bytes().first().copied() else {
            break;
        };
        if quote != b'"' && quote != b'\'' {
            rest = after;
            continue;
        }
        let value_rest = &after[1..];
        let Some(end) = value_rest.find(char::from(quote)) else {
            break;
        };
        if let Some(id) = crate::poll_deadline::normalize_uuid(&value_rest[..end]) {
            ids.insert(id);
        }
        rest = &value_rest[end + 1..];
    }
    ids.into_iter().collect()
}
fn build_engine() -> Engine {
    use rhai::packages::{
        ArithmeticPackage, BasicArrayPackage, BasicIteratorPackage, BasicMapPackage,
        BasicMathPackage, BasicStringPackage, BitFieldPackage, LogicPackage, MoreStringPackage,
        Package as _,
    };
    let mut engine = Engine::new_raw();
    engine.set_optimization_level(rhai::OptimizationLevel::None);
    ArithmeticPackage::new().register_into_engine(&mut engine);
    LogicPackage::new().register_into_engine(&mut engine);
    BasicStringPackage::new().register_into_engine(&mut engine);
    MoreStringPackage::new().register_into_engine(&mut engine);
    BasicMathPackage::new().register_into_engine(&mut engine);
    BasicArrayPackage::new().register_into_engine(&mut engine);
    BasicMapPackage::new().register_into_engine(&mut engine);
    BasicIteratorPackage::new().register_into_engine(&mut engine);
    BitFieldPackage::new().register_into_engine(&mut engine);
    crate::dsl::register(&mut engine);
    crate::plugins::register(&mut engine);
    engine.register_fn(OLD_OF, |item: Dynamic| was(&item));
    engine.register_fn(TEMPLATE_USER, |value: Dynamic| format_template_user(&value));
    engine.register_fn(TEMPLATE_RICH, |value: ImmutableString| {
        finalize_template_rich(value.as_str())
    });
    engine.set_allow_looping(false);
    engine.set_allow_loop_expressions(false);
    engine.set_allow_statement_expression(false);
    engine.set_allow_shadowing(false);
    engine.set_strict_variables(true);
    engine.set_fail_on_invalid_map_property(false);
    engine.set_max_operations(MAX_OPERATIONS);
    engine.on_progress(|_| {
        let (left, budget) = (LEFT.get(), BUDGET.get());
        if left == 0 {
            return Some(Dynamic::from(OVER_LIMIT));
        }
        if budget == 0 {
            return Some(Dynamic::from(OVER_BUDGET));
        }
        LEFT.set(left - 1);
        BUDGET.set(budget - 1);
        None
    });
    engine.set_max_expr_depths(MAX_EXPRESSION_DEPTH, MAX_EXPRESSION_DEPTH);
    engine.set_max_call_levels(MAX_CALL_LEVELS);
    engine.set_max_string_size(MAX_STRING_BYTES);
    engine.set_max_array_size(MAX_ARRAY_LENGTH);
    engine.set_max_map_size(MAX_MAP_KEYS);
    for symbol in DISABLED_SYMBOLS {
        engine.disable_symbol(symbol);
    }
    engine.on_print(|_| {});
    engine.on_debug(|_, _, _| {});
    engine
}
fn was(item: &Dynamic) -> Dynamic {
    usize::try_from(item.tag())
        .ok()
        .and_then(|tag| tag.checked_sub(1))
        .and_then(|at| OLDS.with_borrow(|olds| olds.get(at).cloned()))
        .unwrap_or_else(|| Dynamic::from_map(rhai::Map::new()))
}
pub(crate) const MOST_OLDS: usize = 32_767;
#[cfg(target_pointer_width = "64")]
pub(crate) type DynamicTag = i32;
#[cfg(target_pointer_width = "32")]
pub(crate) type DynamicTag = i16;
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Item {
    pub(crate) now: Value,
    pub(crate) was: Option<Value>,
}
#[derive(Debug, Clone, Copy)]
pub(crate) struct Mark {
    names: usize,
    olds: usize,
}
pub(crate) struct Bindings {
    scope: Scope<'static>,
    olds: Vec<Dynamic>,
}

impl Bindings {
    pub(crate) fn names<'a>(handles: impl IntoIterator<Item = &'a str>) -> Self {
        let mut scope = Scope::new();
        for name in handles.into_iter().chain([OLD, NOW, TODAY, TRIGGER, TIME]) {
            scope.push_constant_dynamic(name.to_owned(), Dynamic::UNIT);
        }
        Self {
            scope,
            olds: Vec::new(),
        }
    }
    pub(crate) fn values(
        handles: impl IntoIterator<Item = (String, Value, Type)>,
        now: i64,
        trigger: &Value,
        old: (Value, Type),
    ) -> Result<Self, String> {
        Self::values_with_trigger(handles, now, to_dynamic(trigger)?, old)
    }
    pub(crate) fn values_with_trigger(
        handles: impl IntoIterator<Item = (String, Value, Type)>,
        now: i64,
        trigger: Dynamic,
        old: (Value, Type),
    ) -> Result<Self, String> {
        let mut scope = Scope::new();
        for (name, value, ty) in handles.into_iter().chain([(OLD.to_owned(), old.0, old.1)]) {
            scope.push_constant_dynamic(name, crate::dsl::to_script(&value, &ty)?);
        }
        let today = chrono::DateTime::from_timestamp_millis(now).map_or_else(String::new, |time| {
            time.date_naive().format("%Y-%m-%d").to_string()
        });
        scope.push_constant_dynamic(NOW, crate::dsl::time_value(now));
        scope.push_constant_dynamic(
            TODAY,
            crate::dsl::to_script(&Value::String(today), &Type::Time)?,
        );
        scope.push_constant_dynamic(TRIGGER, trigger);
        scope.push_constant_dynamic(TIME, crate::dsl::time_package(now));
        Ok(Self {
            scope,
            olds: Vec::new(),
        })
    }
    pub(crate) fn item(&mut self, item: &Item, ty: &Type) -> Result<Dynamic, String> {
        let mut value = crate::dsl::to_script(&item.now, ty)?;
        if let Some(was) = &item.was
            && self.olds.len() < MOST_OLDS
            && let Ok(tag) = (self.olds.len() + 1).try_into()
        {
            self.olds.push(crate::dsl::to_script(was, ty)?);
            value.set_tag(tag);
        }
        Ok(value)
    }
    pub(crate) fn items(&mut self, items: &[Item], ty: &Type) -> Result<Dynamic, String> {
        let of = match ty {
            Type::List {
                item: Some(item), ..
            } => item.as_ref(),
            _ => &Type::Any,
        };
        items
            .iter()
            .map(|item| self.item(item, of))
            .collect::<Result<rhai::Array, _>>()
            .map(Dynamic::from_array)
    }
    pub(crate) fn items_indexed(
        &mut self,
        items: &[Item],
        ty: &Type,
    ) -> Result<(Dynamic, HashMap<DynamicTag, usize>), String> {
        let of = match ty {
            Type::List {
                item: Some(item), ..
            } => item.as_ref(),
            _ => &Type::Any,
        };
        let mut index_by_tag = HashMap::with_capacity(items.len());
        let mut out = rhai::Array::with_capacity(items.len());
        for (index, item) in items.iter().enumerate() {
            let mut value = self.item(item, of)?;
            let tag = if value.tag() > 0 {
                value.tag()
            } else {
                let raw = DynamicTag::try_from(index)
                    .ok()
                    .and_then(|n| n.checked_add(1))
                    .and_then(DynamicTag::checked_neg)
                    .ok_or_else(|| "list holds too many items".to_owned())?;
                value.set_tag(raw);
                raw
            };
            index_by_tag.insert(tag, index);
            out.push(value);
        }
        Ok((Dynamic::from_array(out), index_by_tag))
    }
    pub(crate) fn with_bound<T>(
        &mut self,
        name: &str,
        value: impl FnOnce(&mut Self) -> Result<Dynamic, String>,
        body: impl FnOnce(&mut Self) -> Result<T, String>,
    ) -> Result<T, String> {
        let mark = self.mark();
        let result = value(self).and_then(|value| {
            self.scope.push_constant_dynamic(name.to_owned(), value);
            body(self)
        });
        self.rewind(mark);
        result
    }
    pub(crate) fn with<T>(
        &mut self,
        name: &str,
        value: &Value,
        ty: &Type,
        body: impl FnOnce(&mut Self) -> Result<T, String>,
    ) -> Result<T, String> {
        self.with_bound(name, |_| crate::dsl::to_script(value, ty), body)
    }
    pub(crate) fn bind(&mut self, name: &str, value: Dynamic) {
        self.scope.push_constant_dynamic(name.to_owned(), value);
    }
    pub(crate) fn mark(&self) -> Mark {
        Mark {
            names: self.scope.len(),
            olds: self.olds.len(),
        }
    }
    pub(crate) fn rewind(&mut self, mark: Mark) {
        self.scope.rewind(mark.names);
        self.olds.truncate(mark.olds);
    }
    pub(crate) fn bind_value(
        &mut self,
        name: &str,
        value: &Value,
        ty: &Type,
    ) -> Result<(), String> {
        let value = crate::dsl::to_script(value, ty)?;
        self.scope.push_constant_dynamic(name.to_owned(), value);
        Ok(())
    }
    pub(crate) fn with_name<T>(&mut self, name: &str, body: impl FnOnce(&Self) -> T) -> T {
        let size = self.scope.len();
        self.scope
            .push_constant_dynamic(name.to_owned(), Dynamic::UNIT);
        let result = body(self);
        self.scope.rewind(size);
        result
    }
    pub(crate) fn preview(&self, name: &str) -> Option<Value> {
        let dynamic = self.scope.get_value::<Dynamic>(name)?;
        Some(dynamic_preview(&dynamic))
    }
}
pub(crate) fn dynamic_preview(dynamic: &Dynamic) -> Value {
    if let Ok(val) = crate::dsl::from_script(dynamic) {
        return val;
    }
    if let Ok(val) = rhai::serde::from_dynamic::<Value>(dynamic) {
        return val;
    }
    Value::String(dynamic.to_string())
}
fn hash_bytes(mut hash: u64, bytes: &[u8]) -> u64 {
    for &byte in bytes {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    hash
}

fn ast_cache_hash(expression: &str, scope: &Scope<'static>) -> u64 {
    let mut hash = 0xcbf2_9ce4_8422_2325_u64;
    hash = hash_bytes(hash, expression.as_bytes());
    hash = hash_bytes(hash, &[0xff]);
    for (name, _, _) in scope.iter_raw() {
        hash = hash_bytes(hash, name.as_bytes());
        hash = hash_bytes(hash, &[0xfe]);
    }
    hash
}

fn scope_matches(names: &[String], scope: &Scope<'static>) -> bool {
    names.len() == scope.len()
        && names
            .iter()
            .zip(scope.iter_raw())
            .all(|(expected, (actual, _, _))| expected == actual)
}

fn compile_cached(bindings: &Bindings, expression: &str) -> Result<AST, rhai::ParseError> {
    let hash = ast_cache_hash(expression, &bindings.scope);
    if let Some(ast) = AST_CACHE.with_borrow(|cache| {
        cache
            .get(&hash)
            .filter(|entry| {
                entry.expression == expression && scope_matches(&entry.scope_names, &bindings.scope)
            })
            .map(|entry| entry.ast.clone())
    }) {
        return Ok(ast);
    }
    let ast =
        ENGINE.with(|engine| engine.compile_expression_with_scope(&bindings.scope, expression))?;
    let scope_names = bindings
        .scope
        .iter_raw()
        .map(|(name, _, _)| name.to_owned())
        .collect();
    AST_CACHE.with_borrow_mut(|cache| {
        if cache.len() >= AST_CACHE_MAX {
            cache.clear();
        }
        cache.insert(
            hash,
            AstCacheEntry {
                expression: expression.to_owned(),
                scope_names,
                ast: ast.clone(),
            },
        );
    });
    Ok(ast)
}

pub(crate) fn compile(bindings: &Bindings, expression: &str) -> Result<AST, String> {
    compile_cached(bindings, expression).map_err(|error| error.to_string())
}
pub(crate) fn evaluate(bindings: &mut Bindings, ast: &AST) -> Result<Value, String> {
    crate::dsl::from_script(&evaluate_value(bindings, ast)?)
}
pub(crate) fn evaluate_value(bindings: &mut Bindings, ast: &AST) -> Result<Dynamic, String> {
    start_expression();
    lent(bindings, |scope| {
        ENGINE.with(|engine| engine.eval_ast_with_scope::<Dynamic>(scope, ast))
    })
    .map_err(|error| stopped(&error).unwrap_or_else(|| error.to_string()))
}
fn lent<T>(bindings: &mut Bindings, body: impl FnOnce(&mut Scope<'static>) -> T) -> T {
    struct Lend<'a> {
        olds: &'a mut Vec<Dynamic>,
        before: Vec<Dynamic>,
    }
    impl Drop for Lend<'_> {
        fn drop(&mut self) {
            *self.olds = OLDS.replace(std::mem::take(&mut self.before));
        }
    }
    let before = OLDS.replace(std::mem::take(&mut bindings.olds));
    let _lend = Lend {
        olds: &mut bindings.olds,
        before,
    };
    body(&mut bindings.scope)
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Placed {
    pub(crate) message: String,
    pub(crate) at: Option<(usize, usize)>,
}
fn without_places(message: &str) -> String {
    const OPEN: &str = " (line ";
    let mut out = String::with_capacity(message.len());
    let mut rest = message;
    while let Some(at) = rest.find(OPEN) {
        let (before, place) = rest.split_at(at);
        out.push_str(before);
        let close = place.find(')').filter(|close| {
            place
                .get(OPEN.len()..*close)
                .and_then(|inside| inside.split_once(", position "))
                .is_some_and(|(line, column)| {
                    line.bytes().all(|byte| byte.is_ascii_digit())
                        && column.bytes().all(|byte| byte.is_ascii_digit())
                })
        });
        if let Some(close) = close {
            rest = place.get(close + 1..).unwrap_or_default();
        } else {
            out.push_str(OPEN);
            rest = place.get(OPEN.len()..).unwrap_or_default();
        }
    }
    out.push_str(rest);
    out
}
fn place_of(position: rhai::Position) -> Option<(usize, usize)> {
    Some((position.line()?, position.position()?))
}
pub(crate) fn compile_placed(bindings: &Bindings, expression: &str) -> Result<AST, Placed> {
    compile_cached(bindings, expression).map_err(|error| Placed {
        message: without_places(&error.err_type().to_string()),
        at: place_of(error.position()),
    })
}
pub(crate) fn evaluate_placed(bindings: &mut Bindings, ast: &AST) -> Result<Value, Placed> {
    let value = evaluate_value_placed(bindings, ast)?;
    crate::dsl::from_script(&value).map_err(|message| Placed { message, at: None })
}
pub(crate) fn evaluate_value_placed(bindings: &mut Bindings, ast: &AST) -> Result<Dynamic, Placed> {
    start_expression();
    lent(bindings, |scope| {
        ENGINE.with(|engine| engine.eval_ast_with_scope::<Dynamic>(scope, ast))
    })
    .map_err(|mut error| {
        let at = place_of(error.take_position());
        let message = stopped(&error).unwrap_or_else(|| without_places(&error.to_string()));
        Placed { message, at }
    })
}
fn stopped(error: &rhai::EvalAltResult) -> Option<String> {
    match error {
        rhai::EvalAltResult::ErrorTerminated(why, ..) => Some(why.to_string()),
        rhai::EvalAltResult::ErrorTooManyOperations(..) => Some(OVER_LIMIT.to_owned()),
        rhai::EvalAltResult::ErrorInFunctionCall(_, _, inner, ..) => stopped(inner),
        _ => None,
    }
}
pub(crate) fn usable_name(name: &str) -> bool {
    compile(&Bindings::names([name]), name).is_ok()
}

fn to_dynamic(value: &Value) -> Result<Dynamic, String> {
    rhai::serde::to_dynamic(value).map_err(|error| error.to_string())
}
