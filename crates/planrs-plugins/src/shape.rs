use std::collections::BTreeMap;

use planrs_automation::dsl::Type;
use planrs_automation::plugins::PluginFunctionKind;
use wit_parser::{Handle, Resolve, Type as WitType, TypeDef, TypeDefKind, TypeOwner};
const MAX_TYPE_DEPTH: usize = 32;
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Shape {
    Bool,
    S8,
    S16,
    S32,
    S64,
    U8,
    U16,
    U32,
    U64,
    F32,
    F64,
    Char,
    String,
    List(Box<Self>),
    Record(Vec<Field>),
    Option(Box<Self>),
    Enum(Vec<String>),
    Json,
    Time,
    Place,
    Url,
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Field {
    pub(crate) wit_name: String,
    pub(crate) name: String,
    pub(crate) shape: Shape,
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Returns {
    Nothing,
    Value(Shape),
    Result {
        ok: Option<Shape>,
        err: Option<Shape>,
    },
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Param {
    pub(crate) wit_name: String,
    pub(crate) name: String,
    pub(crate) shape: Shape,
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Signature {
    pub(crate) interface: String,
    pub(crate) wit_name: String,
    pub(crate) name: String,
    pub(crate) kind: PluginFunctionKind,
    pub(crate) params: Vec<Param>,
    pub(crate) returns: Returns,
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct TriggerSignature {
    pub(crate) interface: String,
    pub(crate) wit_name: String,
    pub(crate) name: String,
    pub(crate) params: Vec<Param>,
    pub(crate) payload: Option<Shape>,
}

impl TriggerSignature {
    pub(crate) fn dsl_type(&self) -> Type {
        self.payload.as_ref().map_or_else(
            || Type::Record {
                fields: BTreeMap::new(),
            },
            Shape::dsl_type,
        )
    }
}

impl Shape {
    pub(crate) fn dsl_type(&self) -> Type {
        match self {
            Self::Bool => Type::Boolean,
            Self::S8
            | Self::S16
            | Self::S32
            | Self::S64
            | Self::U8
            | Self::U16
            | Self::U32
            | Self::U64 => Type::Integer,
            Self::F32 | Self::F64 => Type::Float,
            Self::Char | Self::String | Self::Enum(_) => Type::String,
            Self::List(item) => Type::List {
                item: Some(Box::new(item.dsl_type())),
            },
            Self::Record(fields) => Type::Record {
                fields: fields
                    .iter()
                    .map(|field| (field.name.clone(), field.shape.dsl_type()))
                    .collect::<BTreeMap<_, _>>(),
            },
            Self::Option(inner) => inner.dsl_type(),
            Self::Json => Type::Any,
            Self::Time => Type::Time,
            Self::Place => Type::Coordinates,
            Self::Url => Type::Url,
        }
    }
}

impl Returns {
    pub(crate) fn dsl_type(&self) -> Type {
        match self {
            Self::Nothing | Self::Result { ok: None, .. } => Type::Nothing,
            Self::Value(shape)
            | Self::Result {
                ok: Some(shape), ..
            } => shape.dsl_type(),
        }
    }
}
pub(crate) fn snake(name: &str) -> String {
    name.replace('-', "_")
}
pub(crate) fn returns_of(resolve: &Resolve, result: Option<&WitType>) -> Result<Returns, String> {
    let Some(result) = result else {
        return Ok(Returns::Nothing);
    };
    if let Some(def) = typedef(resolve, result)
        && special(resolve, def).is_none()
    {
        match &def.kind {
            TypeDefKind::Result(result) => {
                let shape = |ty: &Option<WitType>| {
                    ty.as_ref().map(|ty| shape_of(resolve, ty, 0)).transpose()
                };
                return Ok(Returns::Result {
                    ok: shape(&result.ok)?,
                    err: shape(&result.err)?,
                });
            }
            TypeDefKind::Type(inner) => return returns_of(resolve, Some(inner)),
            _ => {}
        }
    }
    shape_of(resolve, result, 0).map(Returns::Value)
}
pub(crate) fn shape_of(resolve: &Resolve, ty: &WitType, depth: usize) -> Result<Shape, String> {
    if depth > MAX_TYPE_DEPTH {
        return Err(format!("a type nested deeper than {MAX_TYPE_DEPTH} levels"));
    }
    let def = match ty {
        WitType::Bool => return Ok(Shape::Bool),
        WitType::S8 => return Ok(Shape::S8),
        WitType::S16 => return Ok(Shape::S16),
        WitType::S32 => return Ok(Shape::S32),
        WitType::S64 => return Ok(Shape::S64),
        WitType::U8 => return Ok(Shape::U8),
        WitType::U16 => return Ok(Shape::U16),
        WitType::U32 => return Ok(Shape::U32),
        WitType::U64 => return Ok(Shape::U64),
        WitType::F32 => return Ok(Shape::F32),
        WitType::F64 => return Ok(Shape::F64),
        WitType::Char => return Ok(Shape::Char),
        WitType::String => return Ok(Shape::String),
        WitType::ErrorContext => return Err("an `error-context`".to_owned()),
        WitType::Id(id) => &resolve.types[*id],
    };
    if let Some(shape) = special(resolve, def) {
        return Ok(shape);
    }
    let named = |what: &str| match &def.name {
        Some(name) => format!("the {what} `{name}`"),
        None => format!("a {what}"),
    };
    let next = depth + 1;
    match &def.kind {
        TypeDefKind::Type(inner) => shape_of(resolve, inner, next),
        TypeDefKind::Record(record) => record
            .fields
            .iter()
            .map(|field| {
                Ok(Field {
                    wit_name: field.name.clone(),
                    name: snake(&field.name),
                    shape: shape_of(resolve, &field.ty, next)?,
                })
            })
            .collect::<Result<Vec<_>, String>>()
            .map(Shape::Record),
        TypeDefKind::List(WitType::U8) => Err("a `list<u8>` (bytes)".to_owned()),
        TypeDefKind::List(item) => Ok(Shape::List(Box::new(shape_of(resolve, item, next)?))),
        TypeDefKind::Option(inner) => Ok(Shape::Option(Box::new(shape_of(resolve, inner, next)?))),
        TypeDefKind::Enum(cases) => Ok(Shape::Enum(
            cases.cases.iter().map(|case| case.name.clone()).collect(),
        )),
        TypeDefKind::Result(_) => {
            Err("a `result` inside another type (only a function's result may be one)".to_owned())
        }
        TypeDefKind::Variant(_) => Err(named("variant")),
        TypeDefKind::Flags(_) => Err(named("flags")),
        TypeDefKind::Tuple(_) => Err(named("tuple")),
        TypeDefKind::Resource => Err(named("resource")),
        TypeDefKind::Handle(Handle::Own(resource) | Handle::Borrow(resource)) => {
            Err(match &resolve.types[*resource].name {
                Some(name) => format!("the resource `{name}`"),
                None => "a resource".to_owned(),
            })
        }
        TypeDefKind::Map(..) => Err(named("map")),
        TypeDefKind::FixedLengthList(..) => Err(named("fixed-length list")),
        TypeDefKind::Future(_) => Err(named("future")),
        TypeDefKind::Stream(_) => Err(named("stream")),
        TypeDefKind::Unknown => Err(named("type")),
    }
}

fn typedef<'r>(resolve: &'r Resolve, ty: &WitType) -> Option<&'r TypeDef> {
    match ty {
        WitType::Id(id) => Some(&resolve.types[*id]),
        _ => None,
    }
}
fn special(resolve: &Resolve, def: &TypeDef) -> Option<Shape> {
    let TypeOwner::Interface(interface) = def.owner else {
        return None;
    };
    let interface = &resolve.interfaces[interface];
    if interface.name.as_deref() != Some("types") {
        return None;
    }
    let package = &resolve.packages[interface.package?].name;
    let host = package.namespace == "planrs"
        && package.name == "plugin"
        && package
            .version
            .as_ref()
            .is_some_and(|version| version.major == 0 && version.minor == 1);
    if !host {
        return None;
    }
    match def.name.as_deref()? {
        "json" => Some(Shape::Json),
        "time" => Some(Shape::Time),
        "place" => Some(Shape::Place),
        "url" => Some(Shape::Url),
        _ => None,
    }
}
pub(crate) fn field_docs(
    resolve: &Resolve,
    ty: &WitType,
    prefix: &str,
    docs: &mut BTreeMap<String, String>,
    depth: usize,
) {
    let Some(def) = typedef(resolve, ty) else {
        return;
    };
    if depth > MAX_TYPE_DEPTH || special(resolve, def).is_some() {
        return;
    }
    match &def.kind {
        TypeDefKind::Record(record) => {
            for field in &record.fields {
                let name = snake(&field.name);
                let path = if prefix.is_empty() {
                    name
                } else {
                    format!("{prefix}.{name}")
                };
                if let Some(text) = field.docs.contents.as_deref().map(one_paragraph)
                    && !text.is_empty()
                {
                    docs.insert(path.clone(), text);
                }
                field_docs(resolve, &field.ty, &path, docs, depth + 1);
            }
        }
        TypeDefKind::List(inner) | TypeDefKind::Option(inner) | TypeDefKind::Type(inner) => {
            field_docs(resolve, inner, prefix, docs, depth + 1);
        }
        TypeDefKind::Result(result) => {
            if let Some(ok) = &result.ok {
                field_docs(resolve, ok, prefix, docs, depth + 1);
            }
        }
        _ => {}
    }
}
pub(crate) fn one_paragraph(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}
