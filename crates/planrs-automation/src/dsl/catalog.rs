//! The catalog: every function and operator the DSL knows, each
//! `[types in] -> function -> [type out]`.
//!
//! Overloads are separate entries sharing a `name` (what is written in
//! Rhai) with distinct ids and labels; a call takes the first entry with its
//! name whose parameters fit its arguments. The `time` package's members
//! are entries too, named `time.since` and so on.

use serde::Serialize;

use crate::dsl::Type;

/// How a function is written.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum Form {
    /// `name(a, b)`, or `a.name(b)`.
    Call,
    /// `a op b`.
    Infix,
    /// `op a`.
    Prefix,
    /// A member of the `time` package: `time.hour`, `time.since(t)`.
    Member,
}

/// The types a parameter takes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum Class {
    /// Every type.
    Any,
    /// Text, or a value held as text: a link, a colour, a page, a user.
    Text,
    /// A whole number or a number.
    Number,
    /// A whole number.
    Integer,
    /// Any value, read as true unless it is its zero value where a boolean
    /// is needed (FR-AUTO-189, DR-0071).
    Condition,
    /// A time, or a text literal that reads as one (`"2026-12-04"`).
    Time,
    Duration,
    List,
    /// An object: a record or a dictionary.
    Object,
    /// An item of the list the first parameter takes.
    Item,
    /// The type of the argument before it.
    Same,
    /// One value, written as text where text is needed: text, a number,
    /// a boolean, a time, a duration; not a list or an object.
    Scalar,
    /// A lambda written there, `|item| …`, giving true or false for an item of
    /// the list (DR-0065).
    Test,
    /// A lambda written there, `|item| …`, giving a value for an item.
    Each,
    /// A lambda written there, `|total, item| …`, giving the next total.
    Fold,
    /// A list of numbers or of durations, or one whose items' type is not
    /// known (FR-AUTO-101).
    Amounts,
    /// A list of numbers, of times, or of durations, or one whose items'
    /// type is not known (FR-AUTO-101).
    Ordered,
    /// A lambda written there, `|item| …`, giving a number or a duration
    /// for an item (FR-AUTO-101).
    AmountEach,
    /// A lambda written there, `|item| …`, giving a number, a time, or a
    /// duration for an item (FR-AUTO-101).
    OrderedEach,
    /// One to [`MAX_ITEMS`] items of the list the first parameter takes,
    /// each an argument; only last (FR-AUTO-139).
    Items,
    /// A list of the items of the list the first parameter takes
    /// (FR-AUTO-140).
    Like,
    /// A list of text, or one whose items' type is not known
    /// (FR-AUTO-141).
    Texts,
}

/// The most items one call gives a parameter of [`Class::Items`]
/// (FR-AUTO-139, FR-AUTO-144). Rhai finds a call of `append` with `n`
/// items only after looking up every choice of which arguments to match
/// as any type before it, 2^n − 1 lookups, work it does not count; a few
/// items keep that search short, and the call is charged for it
/// (`lists::appended`, FR-AUTO-074).
pub(super) const MAX_ITEMS: usize = 4;

impl Class {
    /// Whether the parameter takes a lambda written there (DR-0065).
    pub(super) const fn is_function(self) -> bool {
        matches!(
            self,
            Self::Test | Self::Each | Self::Fold | Self::AmountEach | Self::OrderedEach
        )
    }

    /// How people read the class: "text", "a whole number", a list
    /// "[]anything" (FR-AUTO-100).
    pub(super) const fn name(self) -> &'static str {
        match self {
            Self::Any => "anything",
            Self::Text => "text",
            Self::Number => "a number",
            Self::Integer => "a whole number",
            Self::Condition => "a condition (any value)",
            Self::Time => "a time",
            Self::Duration => "a duration",
            Self::List => "[]anything",
            Self::Object => "an object",
            Self::Item => "an item of the list",
            Self::Same => "the same type",
            Self::Scalar => "a value",
            Self::Test => "a function |item| … giving true or false",
            Self::Each => "a function |item| …",
            Self::Fold => "a function |total, item| …",
            Self::Amounts => "[]number or []duration",
            Self::Ordered => "[]number, []time, or []duration",
            Self::AmountEach => "a function |item| … giving a number or a duration",
            Self::OrderedEach => "a function |item| … giving a number, a time, or a duration",
            Self::Items => "one to four items of the list",
            Self::Like => "a list of the same items",
            Self::Texts => "[]text",
        }
    }
}

/// The type a function gives.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum Returns {
    Boolean,
    /// Text.
    Text,
    Integer,
    /// A number, with a fraction.
    Float,
    /// A whole number when every number argument is one, else a number.
    Number,
    Time,
    Duration,
    /// An item of the list in the first argument.
    Item,
    /// The type of the argument before the `same` parameter (the value),
    /// or of the `same` argument when the value's is not known or it is
    /// not there.
    Same,
    /// The two objects' fields together, the second's winning.
    Merged,
    /// The list in the first argument, as it is (`filter`).
    List,
    /// The list in the first argument with the items after it added: its
    /// items' type with each added one's, as the branches of an `if` give
    /// one (FR-AUTO-139, FR-AUTO-140).
    Appended,
    /// A list of what the lambda gives (`map`).
    Mapped,
    /// What the lambda gives, as the initial value (`reduce`).
    Total,
    /// The sum of the list's numbers or durations, or of what the lambda
    /// gives: a whole number when they all are, a number, or a duration
    /// (FR-AUTO-101).
    Sum,
    /// Their mean, median, or a percentile: a number, or a duration
    /// (FR-AUTO-101, FR-AUTO-103).
    Mean,
    /// The smallest or largest of them: of their type (FR-AUTO-101).
    Extreme,
    /// A user of the workspace (FR-AUTO-107).
    User,
    /// The value it is given as it was before the change, of its type
    /// (FR-AUTO-113, DR-0070).
    Old,
}

/// One parameter of a [`Function`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub(super) struct Param {
    pub(super) name: &'static str,
    #[serde(rename = "type")]
    pub(super) class: Class,
}

/// One function or operator of the DSL. Serialized for the editor as
/// `{ id, name, form, label, about, params: [{ name, type }], returns }`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct Function {
    /// Unique among the catalog's entries.
    pub(super) id: &'static str,
    /// What is written in Rhai: `contains`, `==`, `!`, `time.since`.
    pub(super) name: &'static str,
    pub(super) form: Form,
    /// What the editor shows: "contains", "is at least".
    pub(super) label: &'static str,
    /// One sentence on what it does.
    pub(super) about: &'static str,
    pub(super) params: &'static [Param],
    pub(super) returns: Returns,
}

impl Function {
    /// A member of the `time` package read without brackets: a unit of
    /// time (`time.hour`).
    pub(super) fn is_getter(&self) -> bool {
        self.form == Form::Member && self.params.is_empty() && self.returns == Returns::Duration
    }
}

const fn param(name: &'static str, class: Class) -> Param {
    Param { name, class }
}

const fn entry(
    id: &'static str,
    name: &'static str,
    form: Form,
    label: &'static str,
    about: &'static str,
    params: &'static [Param],
    returns: Returns,
) -> Function {
    Function {
        id,
        name,
        form,
        label,
        about,
        params,
        returns,
    }
}

const SAME: &[Param] = &[param("value", Class::Any), param("other", Class::Same)];
const NUMS: &[Param] = &[
    param("number", Class::Number),
    param("other", Class::Number),
];
const NUM: &[Param] = &[param("number", Class::Number)];
const TIMES: &[Param] = &[param("time", Class::Time), param("other", Class::Time)];
const DURS: &[Param] = &[
    param("duration", Class::Duration),
    param("other", Class::Duration),
];
const TEXTS: &[Param] = &[param("text", Class::Text), param("other", Class::Text)];
const CONDS: &[Param] = &[
    param("condition", Class::Condition),
    param("other", Class::Condition),
];
const COND: &[Param] = &[param("condition", Class::Condition)];
const TIME_DUR: &[Param] = &[
    param("time", Class::Time),
    param("duration", Class::Duration),
];
const DUR_TIME: &[Param] = &[
    param("duration", Class::Duration),
    param("time", Class::Time),
];
const DUR_NUM: &[Param] = &[
    param("duration", Class::Duration),
    param("number", Class::Number),
];
const NUM_DUR: &[Param] = &[
    param("number", Class::Number),
    param("duration", Class::Duration),
];
const DUR: &[Param] = &[param("duration", Class::Duration)];
const TEXT_VALUE: &[Param] = &[param("text", Class::Text), param("value", Class::Scalar)];
const VALUE_TEXT: &[Param] = &[param("value", Class::Scalar), param("text", Class::Text)];
const OBJECTS: &[Param] = &[
    param("object", Class::Object),
    param("other", Class::Object),
];
const VALUE: &[Param] = &[param("value", Class::Any)];
const TEXT_PART: &[Param] = &[param("text", Class::Text), param("part", Class::Text)];
const PARSE: &[Param] = &[param("text", Class::Text)];
const LIST: &[Param] = &[param("list", Class::List)];
const LIST_INT: &[Param] = &[param("list", Class::List), param("index", Class::Integer)];
const LIST_ITEM: &[Param] = &[param("list", Class::List), param("item", Class::Item)];
const CHOICE: &[Param] = &[
    param("condition", Class::Condition),
    param("value", Class::Any),
    param("other", Class::Same),
];
const AT: &[Param] = &[param("time", Class::Time)];
const TIME_YMD: &[Param] = &[
    param("time", Class::Time),
    param("years", Class::Integer),
    param("months", Class::Integer),
    param("days", Class::Integer),
];
const TIME_LAYOUT: &[Param] = &[param("time", Class::Time), param("layout", Class::Text)];
const DUR_STEP: &[Param] = &[
    param("duration", Class::Duration),
    param("step", Class::Duration),
];
const TIME_STEP: &[Param] = &[param("time", Class::Time), param("step", Class::Duration)];
const NONE: &[Param] = &[];
const YMD: &[Param] = &[
    param("year", Class::Integer),
    param("month", Class::Integer),
    param("day", Class::Integer),
];
const YMDHM: &[Param] = &[
    param("year", Class::Integer),
    param("month", Class::Integer),
    param("day", Class::Integer),
    param("hour", Class::Integer),
    param("minute", Class::Integer),
];
const SECONDS: &[Param] = &[param("seconds", Class::Integer)];

/// The name and id of the function that gives a user by their id, which
/// takes only an id written there (FR-AUTO-107).
pub(super) const USER: &str = "user";
/// The function that gives a value as it was before the change, given a
/// chip (DR-0070).
pub(super) const OLD_AT: &str = "old";

static FUNCTIONS: &[Function] = &[
    entry(
        "is",
        "==",
        Form::Infix,
        "is",
        "Whether the two values are the same.",
        SAME,
        Returns::Boolean,
    ),
    entry(
        "is_not",
        "!=",
        Form::Infix,
        "is not",
        "Whether the two values differ.",
        SAME,
        Returns::Boolean,
    ),
    entry(
        "more",
        ">",
        Form::Infix,
        "is more than",
        "Whether the first number is larger than the second.",
        NUMS,
        Returns::Boolean,
    ),
    entry(
        "at_least",
        ">=",
        Form::Infix,
        "is at least",
        "Whether the first number is the second or larger.",
        NUMS,
        Returns::Boolean,
    ),
    entry(
        "less",
        "<",
        Form::Infix,
        "is less than",
        "Whether the first number is smaller than the second.",
        NUMS,
        Returns::Boolean,
    ),
    entry(
        "at_most",
        "<=",
        Form::Infix,
        "is at most",
        "Whether the first number is the second or smaller.",
        NUMS,
        Returns::Boolean,
    ),
    entry(
        "after",
        ">",
        Form::Infix,
        "is after",
        "Whether the first time comes after the second.",
        TIMES,
        Returns::Boolean,
    ),
    entry(
        "on_or_after",
        ">=",
        Form::Infix,
        "is on or after",
        "Whether the first time is the second or comes after it.",
        TIMES,
        Returns::Boolean,
    ),
    entry(
        "before",
        "<",
        Form::Infix,
        "is before",
        "Whether the first time comes before the second.",
        TIMES,
        Returns::Boolean,
    ),
    entry(
        "on_or_before",
        "<=",
        Form::Infix,
        "is on or before",
        "Whether the first time is the second or comes before it.",
        TIMES,
        Returns::Boolean,
    ),
    entry(
        "longer",
        ">",
        Form::Infix,
        "is longer than",
        "Whether the first duration is longer than the second.",
        DURS,
        Returns::Boolean,
    ),
    entry(
        "at_least_as_long",
        ">=",
        Form::Infix,
        "is at least as long as",
        "Whether the first duration is the second or longer.",
        DURS,
        Returns::Boolean,
    ),
    entry(
        "shorter",
        "<",
        Form::Infix,
        "is shorter than",
        "Whether the first duration is shorter than the second.",
        DURS,
        Returns::Boolean,
    ),
    entry(
        "at_most_as_long",
        "<=",
        Form::Infix,
        "is at most as long as",
        "Whether the first duration is the second or shorter.",
        DURS,
        Returns::Boolean,
    ),
    entry(
        "text_after",
        ">",
        Form::Infix,
        "sorts after",
        "Whether the first text sorts after the second, character by character.",
        TEXTS,
        Returns::Boolean,
    ),
    entry(
        "text_on_or_after",
        ">=",
        Form::Infix,
        "sorts with or after",
        "Whether the first text is the second or sorts after it.",
        TEXTS,
        Returns::Boolean,
    ),
    entry(
        "text_before",
        "<",
        Form::Infix,
        "sorts before",
        "Whether the first text sorts before the second, character by character.",
        TEXTS,
        Returns::Boolean,
    ),
    entry(
        "text_on_or_before",
        "<=",
        Form::Infix,
        "sorts with or before",
        "Whether the first text is the second or sorts before it.",
        TEXTS,
        Returns::Boolean,
    ),
    entry(
        "and",
        "&&",
        Form::Infix,
        "and",
        "Whether both conditions hold.",
        CONDS,
        Returns::Boolean,
    ),
    entry(
        "or",
        "||",
        Form::Infix,
        "or",
        "Whether either condition holds.",
        CONDS,
        Returns::Boolean,
    ),
    entry(
        "not",
        "!",
        Form::Prefix,
        "not",
        "Whether the condition does not hold.",
        COND,
        Returns::Boolean,
    ),
    entry(
        "or_else",
        "??",
        Form::Infix,
        "or else",
        "The second value when the first is not there.",
        SAME,
        Returns::Same,
    ),
    entry(
        "plus",
        "+",
        Form::Infix,
        "plus",
        "The sum of the two numbers.",
        NUMS,
        Returns::Number,
    ),
    entry(
        "time_plus",
        "+",
        Form::Infix,
        "plus the duration",
        "The time that long after.",
        TIME_DUR,
        Returns::Time,
    ),
    entry(
        "duration_plus_time",
        "+",
        Form::Infix,
        "added to the time",
        "The time that long after.",
        DUR_TIME,
        Returns::Time,
    ),
    entry(
        "duration_plus",
        "+",
        Form::Infix,
        "plus the other duration",
        "The two durations together.",
        DURS,
        Returns::Duration,
    ),
    entry(
        "join",
        "+",
        Form::Infix,
        "followed by",
        "The first text followed by the second.",
        TEXTS,
        Returns::Text,
    ),
    entry(
        "join_value",
        "+",
        Form::Infix,
        "followed by the value",
        "The text followed by the value written as text.",
        TEXT_VALUE,
        Returns::Text,
    ),
    entry(
        "value_join",
        "+",
        Form::Infix,
        "written before",
        "The value written as text, followed by the text.",
        VALUE_TEXT,
        Returns::Text,
    ),
    entry(
        "merge",
        "+",
        Form::Infix,
        "merged with",
        "The first object with the second's fields added, the second's winning.",
        OBJECTS,
        Returns::Merged,
    ),
    entry(
        "minus",
        "-",
        Form::Infix,
        "minus",
        "The first number less the second.",
        NUMS,
        Returns::Number,
    ),
    entry(
        "time_minus",
        "-",
        Form::Infix,
        "minus the duration",
        "The time that long before.",
        TIME_DUR,
        Returns::Time,
    ),
    entry(
        "time_since",
        "-",
        Form::Infix,
        "since",
        "How long from the second time to the first.",
        TIMES,
        Returns::Duration,
    ),
    entry(
        "duration_minus",
        "-",
        Form::Infix,
        "minus the other duration",
        "The first duration less the second.",
        DURS,
        Returns::Duration,
    ),
    entry(
        "times",
        "*",
        Form::Infix,
        "times",
        "The product of the two numbers.",
        NUMS,
        Returns::Number,
    ),
    entry(
        "duration_times",
        "*",
        Form::Infix,
        "times the number",
        "The duration that many times over.",
        DUR_NUM,
        Returns::Duration,
    ),
    entry(
        "number_times_duration",
        "*",
        Form::Infix,
        "times the duration",
        "The duration that many times over.",
        NUM_DUR,
        Returns::Duration,
    ),
    entry(
        "divided",
        "/",
        Form::Infix,
        "divided by",
        "The first number divided by the second; whole numbers divide to a whole number, rounded toward zero.",
        NUMS,
        Returns::Number,
    ),
    entry(
        "duration_divided",
        "/",
        Form::Infix,
        "divided by the number",
        "The duration divided by the number.",
        DUR_NUM,
        Returns::Duration,
    ),
    entry(
        "duration_ratio",
        "/",
        Form::Infix,
        "divided by the duration",
        "How many times the second duration fits in the first.",
        DURS,
        Returns::Float,
    ),
    entry(
        "negate",
        "-",
        Form::Prefix,
        "negative",
        "The number with its sign changed.",
        NUM,
        Returns::Number,
    ),
    entry(
        "duration_negate",
        "-",
        Form::Prefix,
        "negative duration",
        "The duration with its sign changed.",
        DUR,
        Returns::Duration,
    ),
    entry(
        "is_empty",
        "is_empty",
        Form::Call,
        "is empty",
        "Whether the value is not there, or is empty text, an empty list, or an empty object.",
        VALUE,
        Returns::Boolean,
    ),
    entry(
        "is_set",
        "is_set",
        Form::Call,
        "is not empty",
        "Whether the value is there and is not empty.",
        VALUE,
        Returns::Boolean,
    ),
    entry(
        "contains",
        "contains",
        Form::Call,
        "contains",
        "Whether the text contains the part.",
        TEXT_PART,
        Returns::Boolean,
    ),
    // FR-AUTO-108: `contains` on a list is `has`.
    entry(
        "contains_item",
        "contains",
        Form::Call,
        "contains the item",
        "Whether the list has the item: assignees.contains(user(\"…\")).",
        LIST_ITEM,
        Returns::Boolean,
    ),
    // FR-AUTO-107: a user by the id the field writes when one is picked.
    entry(
        USER,
        USER,
        Form::Call,
        "the user",
        "The user of that id, written by typing @ and picking one: user(\"…\").",
        &[param("id", Class::Text)],
        Returns::User,
    ),
    // FR-AUTO-113 (DR-0070), FR-AUTO-162–FR-AUTO-168 (DR-0071): the
    // change's parts, functions of a value picked with # (question 8).
    entry(
        OLD_AT,
        OLD_AT,
        Form::Call,
        "the value before the change",
        "The value as it was before the change that started the rule, read only in a rule \
         that starts only on that value; old(item.field) is an item's field as it was. \
         The change's parts are functions, not methods as list functions are: they are \
         about the change, not the value, and a . after a value reads a dictionary's key.",
        VALUE,
        Returns::Old,
    ),
    entry(
        "added",
        "added",
        Form::Call,
        "what the change added",
        "The entries, rows, items, or keys the change added to the value, in a value of \
         its kind, empty when there are none; read only in a rule that starts only on \
         that value. A function, not a method: it is about the change, not the value.",
        VALUE,
        Returns::Old,
    ),
    entry(
        "removed",
        "removed",
        Form::Call,
        "what the change removed",
        "The entries, rows, items, or keys the change removed from the value, as they were, \
         empty when there are none; read only in a rule that starts only on that value. A \
         function, not a method: it is about the change, not the value.",
        VALUE,
        Returns::Old,
    ),
    entry(
        "edited",
        "edited",
        Form::Call,
        "the entries or rows the change edited",
        "A checklist's entries or a table's rows whose fields the change edited, in their \
         order, each with old(item.field); not those it added. To catch an added one too, \
         go through the whole value, where old(item.field) of an added one is nothing. Read \
         only in a rule that starts only on that value. A function, not a method: it is \
         about the change, not the value.",
        VALUE,
        Returns::Old,
    ),
    entry(
        "starts_with",
        "starts_with",
        Form::Call,
        "starts with",
        "Whether the text starts with the part.",
        TEXT_PART,
        Returns::Boolean,
    ),
    entry(
        "ends_with",
        "ends_with",
        Form::Call,
        "ends with",
        "Whether the text ends with the part.",
        TEXT_PART,
        Returns::Boolean,
    ),
    entry(
        "has",
        "has",
        Form::Call,
        "has the item",
        "Whether the list has the item.",
        LIST_ITEM,
        Returns::Boolean,
    ),
    entry(
        "count",
        "count",
        Form::Call,
        "number of items",
        "How many items the list has.",
        LIST,
        Returns::Integer,
    ),
    // DR-0065: what a list's items give, by a lambda written there.
    entry(
        "count_where",
        "count",
        Form::Call,
        "count where",
        "How many items the function gives true for: tasks.count(|t| t.checked).",
        &[param("list", Class::List), param("test", Class::Test)],
        Returns::Integer,
    ),
    entry(
        "filter",
        "filter",
        Form::Call,
        "filter",
        "The items the function gives true for, in order: tasks.filter(|t| !t.checked).",
        &[param("list", Class::List), param("test", Class::Test)],
        Returns::List,
    ),
    entry(
        "map",
        "map",
        Form::Call,
        "map",
        "What the function gives for each item, in order: tasks.map(|t| t.label).",
        &[param("list", Class::List), param("each", Class::Each)],
        Returns::Mapped,
    ),
    entry(
        "reduce",
        "reduce",
        Form::Call,
        "reduce",
        "Folds the items into one value, from the initial one: tasks.reduce(|n, t| n + t.points, 0).",
        &[
            param("list", Class::List),
            param("fold", Class::Fold),
            param("initial", Class::Any),
        ],
        Returns::Total,
    ),
    entry(
        "all",
        "all",
        Form::Call,
        "all",
        "Whether the function gives true for every item (true for no items): tasks.all(|t| t.checked).",
        &[param("list", Class::List), param("test", Class::Test)],
        Returns::Boolean,
    ),
    entry(
        "any",
        "any",
        Form::Call,
        "any",
        "Whether the function gives true for some item: tasks.any(|t| t.label == \"Ship\").",
        &[param("list", Class::List), param("test", Class::Test)],
        Returns::Boolean,
    ),
    entry(
        "find",
        "find",
        Form::Call,
        "find",
        "The first item the function gives true for, or nothing: tasks.find(|t| !t.checked).",
        &[param("list", Class::List), param("test", Class::Test)],
        Returns::Item,
    ),
    // FR-AUTO-101: what a list's numbers, times, or durations add up to,
    // directly or by a lambda.
    entry(
        "sum",
        "sum",
        Form::Call,
        "sum",
        "The list's numbers or durations added up; 0 for none: scores.sum().",
        &[param("list", Class::Amounts)],
        Returns::Sum,
    ),
    entry(
        "sum_by",
        "sum",
        Form::Call,
        "sum of",
        "What the function gives for each item, added up; 0 for none: tasks.sum(|t| t.points).",
        &[param("list", Class::List), param("each", Class::AmountEach)],
        Returns::Sum,
    ),
    entry(
        "avg",
        "avg",
        Form::Call,
        "average",
        "The mean of the list's numbers or durations; nothing for none: scores.avg().",
        &[param("list", Class::Amounts)],
        Returns::Mean,
    ),
    entry(
        "avg_by",
        "avg",
        Form::Call,
        "average of",
        "The mean of what the function gives for each item; nothing for none: tasks.avg(|t| t.points).",
        &[param("list", Class::List), param("each", Class::AmountEach)],
        Returns::Mean,
    ),
    // FR-AUTO-103: the middle of a list's numbers or durations, and a
    // percentile of them, directly or by a lambda; p comes second in both.
    entry(
        "median",
        "median",
        Form::Call,
        "median",
        "The middle of the list's numbers or durations, the mean of the two middle ones for an even count; nothing for none: scores.median().",
        &[param("list", Class::Amounts)],
        Returns::Mean,
    ),
    entry(
        "median_by",
        "median",
        Form::Call,
        "median of",
        "The middle of what the function gives for each item; nothing for none: tasks.median(|t| t.points).",
        &[param("list", Class::List), param("each", Class::AmountEach)],
        Returns::Mean,
    ),
    entry(
        "percentile",
        "percentile",
        Form::Call,
        "percentile",
        "The value p percent of the way from the list's smallest number or duration to its largest (p from 0 to 100), between neighbours as a spreadsheet's PERCENTILE.INC; nothing for none: scores.percentile(90).",
        &[param("list", Class::Amounts), param("p", Class::Number)],
        Returns::Mean,
    ),
    entry(
        "percentile_by",
        "percentile",
        Form::Call,
        "percentile of",
        "The p-th percentile (0 to 100) of what the function gives for each item; nothing for none: tasks.percentile(90, |t| t.points).",
        &[
            param("list", Class::List),
            param("p", Class::Number),
            param("each", Class::AmountEach),
        ],
        Returns::Mean,
    ),
    // FR-AUTO-105, FR-AUTO-106: the list's own items, reordered or cut.
    entry(
        "sort",
        "sort",
        Form::Call,
        "sorted",
        "The items in ascending order: numbers, text by character, times, durations, or booleans; items of another kind last: tags.sort().",
        LIST,
        Returns::List,
    ),
    entry(
        "sort_by",
        "sort_by",
        Form::Call,
        "sorted by",
        "The items in ascending order of what the function gives for each, as sort orders: tasks.sort_by(|t| t.due).",
        &[param("list", Class::List), param("key", Class::Each)],
        Returns::List,
    ),
    entry(
        "reverse",
        "reverse",
        Form::Call,
        "reversed",
        "The items in the opposite order: tasks.reverse().",
        LIST,
        Returns::List,
    ),
    entry(
        "unique",
        "unique",
        Form::Call,
        "without repeats",
        "The items with each value once, the first kept: tags.unique().",
        LIST,
        Returns::List,
    ),
    entry(
        "take",
        "take",
        Form::Call,
        "the first items",
        "The first n items; all of them when there are fewer: tasks.take(3).",
        &[param("list", Class::List), param("count", Class::Integer)],
        Returns::List,
    ),
    entry(
        "skip",
        "skip",
        Form::Call,
        "after the first items",
        "The items after the first n; none when there are fewer: tasks.skip(1).",
        &[param("list", Class::List), param("count", Class::Integer)],
        Returns::List,
    ),
    // FR-AUTO-139–FR-AUTO-141: new lists and text from a list's items.
    entry(
        "append",
        "append",
        Form::Call,
        "with items added",
        "A new list of the items, then the one to four given, the list itself unchanged: tags.append(\"blocked\").",
        &[param("list", Class::List), param("item", Class::Items)],
        Returns::Appended,
    ),
    entry(
        "append_all",
        "append_all",
        Form::Call,
        "with a list added",
        "A new list of the items, then every item of the other list: tags.append_all(more).",
        &[param("list", Class::List), param("other", Class::Like)],
        Returns::Appended,
    ),
    entry(
        "join_items",
        "join",
        Form::Call,
        "joined",
        "The texts in one, the separator between each two: tags.join(\", \").",
        &[param("list", Class::Texts), param("separator", Class::Text)],
        Returns::Text,
    ),
    entry(
        "length",
        "length",
        Form::Call,
        "number of characters",
        "How many characters the text has.",
        PARSE,
        Returns::Integer,
    ),
    entry(
        "lower",
        "lower",
        Form::Call,
        "in lower case",
        "The text in lower case.",
        PARSE,
        Returns::Text,
    ),
    entry(
        "upper",
        "upper",
        Form::Call,
        "in upper case",
        "The text in upper case.",
        PARSE,
        Returns::Text,
    ),
    entry(
        "trim",
        "trim",
        Form::Call,
        "without surrounding spaces",
        "The text without the spaces at its start and end.",
        PARSE,
        Returns::Text,
    ),
    entry(
        "text",
        "text",
        Form::Call,
        "as text",
        "The value written as text; empty text when it is not there.",
        VALUE,
        Returns::Text,
    ),
    entry(
        "to_string",
        "to_string",
        Form::Call,
        "written out",
        "The value written as text.",
        VALUE,
        Returns::Text,
    ),
    entry(
        "choose",
        "choose",
        Form::Call,
        "choose",
        "The value when the condition holds, the other when it does not.",
        CHOICE,
        Returns::Same,
    ),
    // FR-AUTO-190 (DR-0071): what a value counts as where a boolean is
    // needed, which a run reads every such value not known to be a boolean
    // through.
    entry(
        "truthy",
        "truthy",
        Form::Call,
        "counts as true",
        "Whether the value counts as true: anything but false, 0, empty text, an empty \
         list or object, no time, or nothing.",
        VALUE,
        Returns::Boolean,
    ),
    entry(
        "round",
        "round",
        Form::Call,
        "rounded",
        "The number rounded to the nearest whole number.",
        NUM,
        Returns::Integer,
    ),
    entry(
        "min",
        "min",
        Form::Call,
        "the smaller of",
        "The smaller of the two numbers.",
        NUMS,
        Returns::Number,
    ),
    entry(
        "max",
        "max",
        Form::Call,
        "the larger of",
        "The larger of the two numbers.",
        NUMS,
        Returns::Number,
    ),
    entry(
        "min_of",
        "min",
        Form::Call,
        "smallest",
        "The list's smallest number, earliest time, or shortest duration; nothing for none: dates.min().",
        &[param("list", Class::Ordered)],
        Returns::Extreme,
    ),
    entry(
        "min_by",
        "min",
        Form::Call,
        "smallest of",
        "The smallest of what the function gives for each item; nothing for none: tasks.min(|t| t.due).",
        &[
            param("list", Class::List),
            param("each", Class::OrderedEach),
        ],
        Returns::Extreme,
    ),
    entry(
        "max_of",
        "max",
        Form::Call,
        "largest",
        "The list's largest number, latest time, or longest duration; nothing for none: dates.max().",
        &[param("list", Class::Ordered)],
        Returns::Extreme,
    ),
    entry(
        "max_by",
        "max",
        Form::Call,
        "largest of",
        "The largest of what the function gives for each item; nothing for none: tasks.max(|t| t.due).",
        &[
            param("list", Class::List),
            param("each", Class::OrderedEach),
        ],
        Returns::Extreme,
    ),
    entry(
        "first",
        "first",
        Form::Call,
        "first item",
        "The list's first item; nothing when the list is empty.",
        LIST,
        Returns::Item,
    ),
    entry(
        "last",
        "last",
        Form::Call,
        "last item",
        "The list's last item; nothing when the list is empty.",
        LIST,
        Returns::Item,
    ),
    entry(
        "nth",
        "nth",
        Form::Call,
        "item at index",
        "The item at a 0-based index; nothing when out of range: tasks.nth(0).",
        LIST_INT,
        Returns::Item,
    ),
    entry(
        "add",
        "add",
        Form::Call,
        "plus",
        "The time that long after (as Go's Time.Add).",
        TIME_DUR,
        Returns::Time,
    ),
    entry(
        "sub",
        "sub",
        Form::Call,
        "since",
        "How long from the other time to this one (as Go's Time.Sub).",
        TIMES,
        Returns::Duration,
    ),
    entry(
        "time_before",
        "before",
        Form::Call,
        "is before",
        "Whether the time comes before the other.",
        TIMES,
        Returns::Boolean,
    ),
    entry(
        "time_after",
        "after",
        Form::Call,
        "is after",
        "Whether the time comes after the other.",
        TIMES,
        Returns::Boolean,
    ),
    entry(
        "equal",
        "equal",
        Form::Call,
        "is the same time as",
        "Whether the two times are the same moment.",
        TIMES,
        Returns::Boolean,
    ),
    entry(
        "is_zero",
        "is_zero",
        Form::Call,
        "is the zero time",
        "Whether the time is Go's zero time, 1 January of year 1.",
        AT,
        Returns::Boolean,
    ),
    entry(
        "year",
        "year",
        Form::Call,
        "year",
        "The time's year.",
        AT,
        Returns::Integer,
    ),
    entry(
        "month",
        "month",
        Form::Call,
        "month",
        "The time's month, 1 for January to 12 for December.",
        AT,
        Returns::Integer,
    ),
    entry(
        "day",
        "day",
        Form::Call,
        "day of the month",
        "The time's day of the month, from 1 to 31.",
        AT,
        Returns::Integer,
    ),
    entry(
        "weekday",
        "weekday",
        Form::Call,
        "day of the week",
        "The time's day of the week, 0 for Sunday to 6 for Saturday, as Go counts.",
        AT,
        Returns::Integer,
    ),
    entry(
        "year_day",
        "year_day",
        Form::Call,
        "day of the year",
        "The time's day of the year, from 1 to 366.",
        AT,
        Returns::Integer,
    ),
    entry(
        "hour",
        "hour",
        Form::Call,
        "hour",
        "The time's hour, from 0 to 23, in UTC.",
        AT,
        Returns::Integer,
    ),
    entry(
        "minute",
        "minute",
        Form::Call,
        "minute",
        "The time's minute, from 0 to 59.",
        AT,
        Returns::Integer,
    ),
    entry(
        "second",
        "second",
        Form::Call,
        "second",
        "The time's second, from 0 to 59.",
        AT,
        Returns::Integer,
    ),
    entry(
        "unix",
        "unix",
        Form::Call,
        "Unix seconds",
        "The seconds from 1 January 1970 to the time.",
        AT,
        Returns::Integer,
    ),
    entry(
        "unix_milli",
        "unix_milli",
        Form::Call,
        "Unix milliseconds",
        "The milliseconds from 1 January 1970 to the time.",
        AT,
        Returns::Integer,
    ),
    entry(
        "add_date",
        "add_date",
        Form::Call,
        "plus years, months, days",
        "The time moved by years, months, and days, overflowing as Go does: 31 October plus a month is 1 December.",
        TIME_YMD,
        Returns::Time,
    ),
    entry(
        "time_truncate",
        "truncate",
        Form::Call,
        "rounded down to",
        "The time rounded down to a multiple of the step since Go's zero time.",
        TIME_STEP,
        Returns::Time,
    ),
    entry(
        "time_round",
        "round",
        Form::Call,
        "rounded to",
        "The time rounded to the nearest multiple of the step since Go's zero time.",
        TIME_STEP,
        Returns::Time,
    ),
    entry(
        "format",
        "format",
        Form::Call,
        "written as",
        "The time written with Go's reference layout, such as \"2006-01-02 15:04\" or \"Jan 2, 2006\".",
        TIME_LAYOUT,
        Returns::Text,
    ),
    entry(
        "hours",
        "hours",
        Form::Call,
        "in hours",
        "The duration in hours, with a fraction.",
        DUR,
        Returns::Float,
    ),
    entry(
        "minutes",
        "minutes",
        Form::Call,
        "in minutes",
        "The duration in minutes, with a fraction.",
        DUR,
        Returns::Float,
    ),
    entry(
        "seconds",
        "seconds",
        Form::Call,
        "in seconds",
        "The duration in seconds, with a fraction.",
        DUR,
        Returns::Float,
    ),
    entry(
        "milliseconds",
        "milliseconds",
        Form::Call,
        "in milliseconds",
        "The duration in whole milliseconds.",
        DUR,
        Returns::Integer,
    ),
    entry(
        "abs",
        "abs",
        Form::Call,
        "length",
        "The duration without its sign.",
        DUR,
        Returns::Duration,
    ),
    entry(
        "duration_truncate",
        "truncate",
        Form::Call,
        "rounded toward zero to",
        "The duration rounded toward zero to a multiple of the step.",
        DUR_STEP,
        Returns::Duration,
    ),
    entry(
        "duration_round",
        "round",
        Form::Call,
        "rounded to the step",
        "The duration rounded to the nearest multiple of the step, halves away from zero.",
        DUR_STEP,
        Returns::Duration,
    ),
    // FR-AUTO-104: numbers rounded down and up, without a sign, kept
    // between bounds, rounded to digits, and what is left of a division.
    entry(
        "floor",
        "floor",
        Form::Call,
        "rounded down",
        "The largest whole number at most the number; nothing past the whole numbers: floor(2.7).",
        NUM,
        Returns::Integer,
    ),
    entry(
        "ceil",
        "ceil",
        Form::Call,
        "rounded up",
        "The smallest whole number at least the number; nothing past the whole numbers: ceil(2.1).",
        NUM,
        Returns::Integer,
    ),
    entry(
        "number_abs",
        "abs",
        Form::Call,
        "without its sign",
        "The number without its sign; nothing for the smallest whole number: abs(-3).",
        NUM,
        Returns::Number,
    ),
    entry(
        "clamp",
        "clamp",
        Form::Call,
        "kept between",
        "The number kept between the two bounds, given in either order: clamp(progress, 0, 100).",
        &[
            param("number", Class::Number),
            param("low", Class::Number),
            param("high", Class::Number),
        ],
        Returns::Number,
    ),
    entry(
        "round_digits",
        "round",
        Form::Call,
        "rounded to digits",
        "The number rounded to that many decimals, halves away from zero; negative digits round to tens, hundreds: round(3.14159, 2).",
        &[
            param("number", Class::Number),
            param("digits", Class::Integer),
        ],
        Returns::Float,
    ),
    entry(
        "mod",
        "mod",
        Form::Call,
        "modulo",
        "What is left of the number after dividing by the divisor, with the divisor's sign; nothing for 0: mod(-1, 7) is 6.",
        &[
            param("number", Class::Number),
            param("divisor", Class::Number),
        ],
        Returns::Number,
    ),
    entry(
        "time_millisecond",
        "time.millisecond",
        Form::Member,
        "a millisecond",
        "A millisecond.",
        NONE,
        Returns::Duration,
    ),
    entry(
        "time_second",
        "time.second",
        Form::Member,
        "a second",
        "A second.",
        NONE,
        Returns::Duration,
    ),
    entry(
        "time_minute",
        "time.minute",
        Form::Member,
        "a minute",
        "A minute.",
        NONE,
        Returns::Duration,
    ),
    entry(
        "time_hour",
        "time.hour",
        Form::Member,
        "an hour",
        "An hour.",
        NONE,
        Returns::Duration,
    ),
    entry(
        "time_day",
        "time.day",
        Form::Member,
        "a day",
        "A day: 24 hours.",
        NONE,
        Returns::Duration,
    ),
    entry(
        "time_week",
        "time.week",
        Form::Member,
        "a week",
        "A week: 7 days.",
        NONE,
        Returns::Duration,
    ),
    entry(
        "time_now",
        "time.now",
        Form::Member,
        "now",
        "The time this run started.",
        NONE,
        Returns::Time,
    ),
    entry(
        "time_today",
        "time.today",
        Form::Member,
        "today",
        "Midnight UTC of the day this run started.",
        NONE,
        Returns::Time,
    ),
    entry(
        "time_since_now",
        "time.since",
        Form::Member,
        "since",
        "How long from the time to now.",
        AT,
        Returns::Duration,
    ),
    entry(
        "time_till",
        "time.till",
        Form::Member,
        "until",
        "How long from now to the time (Go's Until: until is a word Rhai keeps).",
        AT,
        Returns::Duration,
    ),
    entry(
        "time_date",
        "time.date",
        Form::Member,
        "the date",
        "The time at midnight UTC of a year, a month (1 to 12), and a day; nothing when there is no such day.",
        YMD,
        Returns::Time,
    ),
    entry(
        "time_date_time",
        "time.date",
        Form::Member,
        "the date and time",
        "The time of a year, month, day, hour, and minute, in UTC; nothing when there is no such time.",
        YMDHM,
        Returns::Time,
    ),
    entry(
        "time_parse",
        "time.parse",
        Form::Member,
        "read as a time",
        "The time text gives: 2026-12-04, RFC 3339, or 2026-12-04 09:30; nothing when it does not read.",
        PARSE,
        Returns::Time,
    ),
    entry(
        "time_unix",
        "time.unix",
        Form::Member,
        "from Unix seconds",
        "The time that many seconds after 1 January 1970.",
        SECONDS,
        Returns::Time,
    ),
    entry(
        "time_duration",
        "time.duration",
        Form::Member,
        "read as a duration",
        "The duration text gives, as Go reads it: 1h30m, 45s, 1.5h; nothing when it does not read.",
        PARSE,
        Returns::Duration,
    ),
];

/// The catalog of the DSL's functions and operators.
#[must_use]
pub fn functions() -> &'static [Function] {
    FUNCTIONS
}

/// The parameters of `function` after the first `skip` in a line: "text,
/// text"; `receiver` is the type of the first argument when known.
pub(super) fn signature(function: &Function, receiver: Option<&Type>, skip: usize) -> String {
    function
        .params
        .iter()
        .enumerate()
        .skip(skip)
        .map(|(index, param)| match (param.class, receiver) {
            (Class::Item, Some(Type::List { item: Some(item) })) => item.name(),
            (Class::Items, Some(Type::List { item: Some(item) })) => format!("{}, …", item.name()),
            (Class::Same, Some(first)) if index == 1 && *first != Type::Any => first.name(),
            (Class::Like, Some(list @ Type::List { .. })) => list.name(),
            (class, _) => class.name().to_owned(),
        })
        .collect::<Vec<_>>()
        .join(", ")
}

/// The parameter of `function` that takes its argument at `index`: the
/// last takes every argument after it when it takes items (FR-AUTO-139).
pub(super) fn param_at(function: &Function, index: usize) -> Option<&'static Param> {
    function.params.get(index).or_else(|| {
        function.params.last().filter(|last| {
            last.class == Class::Items && index < function.params.len() - 1 + MAX_ITEMS
        })
    })
}

/// Whether `function` takes `count` arguments: as many as its
/// parameters, or, when the last takes items, one to [`MAX_ITEMS`] of
/// them (FR-AUTO-139).
pub(super) fn takes_count(function: &Function, count: usize) -> bool {
    match function.params.last() {
        Some(last) if last.class == Class::Items => {
            (function.params.len()..function.params.len() + MAX_ITEMS).contains(&count)
        }
        _ => count == function.params.len(),
    }
}

/// Where the value of a function that gives [`Returns::Same`] is: the
/// argument before its `same` parameter.
pub(super) fn value_index(function: &Function) -> Option<usize> {
    function
        .params
        .iter()
        .position(|param| param.class == Class::Same)?
        .checked_sub(1)
}

/// How people read what `function` gives, given the type of the first
/// argument when known.
pub(super) fn returns_name(function: &Function, first: Option<&Type>) -> String {
    match (function.returns, first) {
        (Returns::Boolean, _) => Type::Boolean.name(),
        (Returns::Text, _) => Type::String.name(),
        (Returns::Integer, _) => Type::Integer.name(),
        (Returns::Float | Returns::Number, _) => Type::Float.name(),
        (Returns::Time, _) => Type::Time.name(),
        (Returns::Duration, _) => Type::Duration.name(),
        (Returns::User, _) => Type::User.name(),
        (Returns::Item, Some(Type::List { item: Some(item) })) => item.name(),
        (Returns::Item, _) => "an item".to_owned(),
        (Returns::Same, Some(first)) if value_index(function) == Some(0) && *first != Type::Any => {
            first.name()
        }
        (Returns::List | Returns::Appended | Returns::Old, Some(first)) if *first != Type::Any => {
            first.name()
        }
        (Returns::Same | Returns::Old, _) => "the value's type".to_owned(),
        (Returns::List | Returns::Appended, _) => "the list".to_owned(),
        (Returns::Mapped, _) => "[]anything".to_owned(),
        (Returns::Total, _) => "the initial value's type".to_owned(),
        (Returns::Merged, _) => Type::Record {
            fields: std::collections::BTreeMap::new(),
        }
        .name(),
        (Returns::Sum | Returns::Mean | Returns::Extreme, first) => {
            let known = match first {
                Some(Type::List { item: Some(item) }) if !takes_function(function) => {
                    aggregated(function.returns, item)
                }
                _ => Type::Any,
            };
            match (known, function.returns) {
                (Type::Any, Returns::Extreme) => "a number, a time, or a duration".to_owned(),
                (Type::Any, _) => "a number or a duration".to_owned(),
                (known, _) => known.name(),
            }
        }
    }
}

/// Whether `function` takes a lambda written there (DR-0065).
pub(super) fn takes_function(function: &Function) -> bool {
    function
        .params
        .iter()
        .any(|param| param.class.is_function())
}

/// The type an aggregate that gives `returns` gives for items of `item`
/// (FR-AUTO-101, FR-AUTO-103): a sum of whole numbers is a whole number, a
/// mean a number, the smallest or largest of their own type; anything when
/// the items are of no type it reads.
pub(super) fn aggregated(returns: Returns, item: &Type) -> Type {
    match (returns, item) {
        // The sum of no numbers is 0.
        (Returns::Sum, Type::Integer | Type::Nothing) | (Returns::Extreme, Type::Integer) => {
            Type::Integer
        }
        (Returns::Sum | Returns::Mean | Returns::Extreme, Type::Float)
        | (Returns::Mean, Type::Integer) => Type::Float,
        (Returns::Sum | Returns::Mean | Returns::Extreme, Type::Duration) => Type::Duration,
        (Returns::Extreme, Type::Time) => Type::Time,
        _ => Type::Any,
    }
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;

    use serde_json::json;

    use super::*;

    fn by_id(id: &str) -> &'static Function {
        functions()
            .iter()
            .find(|function| function.id == id)
            .unwrap()
    }

    #[test]
    fn entries_serialize_as_the_editor_reads_them() {
        assert_eq!(
            serde_json::to_value(by_id("contains")).unwrap(),
            json!({
                "id": "contains",
                "name": "contains",
                "form": "call",
                "label": "contains",
                "about": "Whether the text contains the part.",
                "params": [
                    { "name": "text", "type": "text" },
                    { "name": "part", "type": "text" }
                ],
                "returns": "boolean"
            })
        );
        assert_eq!(
            serde_json::to_value(by_id("at_least")).unwrap(),
            json!({
                "id": "at_least",
                "name": ">=",
                "form": "infix",
                "label": "is at least",
                "about": "Whether the first number is the second or larger.",
                "params": [
                    { "name": "number", "type": "number" },
                    { "name": "other", "type": "number" }
                ],
                "returns": "boolean"
            })
        );
        assert_eq!(
            serde_json::to_value(by_id("not")).unwrap(),
            json!({
                "id": "not",
                "name": "!",
                "form": "prefix",
                "label": "not",
                "about": "Whether the condition does not hold.",
                "params": [{ "name": "condition", "type": "condition" }],
                "returns": "boolean"
            })
        );
        assert_eq!(
            serde_json::to_value(by_id("has")).unwrap()["params"][1],
            json!({ "name": "item", "type": "item" })
        );
    }

    #[test]
    fn members_and_time_classes_serialize() {
        assert_eq!(
            serde_json::to_value(by_id("time_since_now")).unwrap(),
            json!({
                "id": "time_since_now",
                "name": "time.since",
                "form": "member",
                "label": "since",
                "about": "How long from the time to now.",
                "params": [{ "name": "time", "type": "time" }],
                "returns": "duration"
            })
        );
        assert_eq!(
            serde_json::to_value(by_id("hours")).unwrap()["returns"],
            json!("float")
        );
        assert_eq!(
            serde_json::to_value(by_id("merge")).unwrap()["params"][0]["type"],
            json!("object")
        );
        assert!(by_id("time_hour").is_getter());
        assert!(!by_id("time_now").is_getter());
        for gone in ["add_days", "days_between"] {
            assert!(functions().iter().all(|function| function.id != gone));
        }
    }

    // FR-AUTO-144: `append` takes the list and one to four items, and says
    // so where it is named.
    #[test]
    fn append_takes_one_to_four_items() {
        let append = by_id("append");
        assert_eq!(MAX_ITEMS, 4);
        assert_eq!(Class::Items.name(), "one to four items of the list");
        assert!(append.about.contains("one to four"));
        for (count, taken) in [(1, false), (2, true), (5, true), (6, false)] {
            assert_eq!(takes_count(append, count), taken, "{count}");
        }
        assert_eq!(
            param_at(append, 4).map(|param| param.class),
            Some(Class::Items)
        );
        assert_eq!(param_at(append, 5), None);
        assert_eq!(param_at(by_id("take"), 2), None);
    }

    #[test]
    fn ids_are_unique_and_overloads_have_their_own_labels() {
        let ids: BTreeSet<&str> = functions().iter().map(|function| function.id).collect();
        assert_eq!(ids.len(), functions().len());
        let labels: BTreeSet<(&str, &str)> = functions()
            .iter()
            .map(|function| (function.name, function.label))
            .collect();
        assert_eq!(labels.len(), functions().len());
    }
}
