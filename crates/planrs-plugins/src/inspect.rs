//! Reading a plugin file (FR-PLUGIN-010, FR-PLUGIN-013, FR-PLUGIN-071,
//! FR-PLUGIN-090, FR-PLUGIN-091): its SHA-256, its manifest, the imports it
//! needs, its typed automation functions, its optional single persistent
//! background activity, and its typed automation triggers.
//!
//! A plugin exports at most three interfaces of its own package (`queries`,
//! `commands`, and at most one `background` with a single `run` entrypoint)
//! plus the optional host `planrs:plugin/validation@0.1.0` settings-validation
//! interface (`FR-PLUGIN-035`), and imports only what the host provides
//! (`planrs:plugin/*@0.1.x`, locked-down WASI 0.2, and at most one own-package
//! `triggers` interface when declaring `[sandbox.background]`).

use std::collections::BTreeSet;

use planrs_automation::plugins::{PluginFunction, PluginFunctionKind, PluginParam, PluginTrigger};
use serde::Serialize;
use sha2::{Digest, Sha256};
use wit_component::DecodedWasm;
use wit_parser::{FunctionKind, PackageId, Resolve, WorldItem, WorldKey};

use crate::manifest::{Manifest, SUPPORTED_HOSTS, read_manifest};
use crate::runtime::LoadStep;
use crate::shape::{
    Param, Returns, Shape, Signature, TriggerSignature, returns_of, shape_of, snake,
};

/// The host interfaces a plugin may import from `planrs:plugin@0.1.x`.
const HOST_INTERFACES: &[&str] = &["types", "config", "storage", "log", "http", "background"];
/// The WASI 0.2 packages linked, locked down.
const WASI_PACKAGES: &[&str] = &["cli", "io", "clocks", "random", "filesystem", "sockets"];

/// A plugin file that may be installed.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Inspected {
    /// The file's SHA-256, lower-case hex.
    pub sha256: String,
    pub manifest: Manifest,
    /// Its functions, queries first, in the order its WIT declares them.
    pub functions: Vec<PluginFunction>,
    /// Its typed triggers, in the order its WIT `triggers` import declares them
    /// (`FR-PLUGIN-090`).
    pub triggers: Vec<PluginTrigger>,
    /// Whether this plugin exports a single persistent background activity
    /// (`FR-PLUGIN-090`, `FR-PLUGIN-091`).
    pub has_background: bool,
    /// Whether this plugin exports `planrs:plugin/validation@0.1.0` to validate
    /// candidate settings before saving (`FR-PLUGIN-035`).
    pub has_validation: bool,
    /// What the runtime needs to call functions.
    #[serde(skip)]
    pub(crate) signatures: Vec<Signature>,
    /// What the runtime needs to dynamically link the plugin's `triggers`
    /// import interface.
    #[serde(skip)]
    pub(crate) trigger_signatures: Vec<TriggerSignature>,
    /// Full WIT name of the exported `background` interface, if any.
    #[serde(skip)]
    pub(crate) background_interface: Option<String>,
    /// Full WIT name of the exported `planrs:plugin/validation` interface, if any.
    #[serde(skip)]
    pub(crate) validation_interface: Option<String>,
}

/// A problem that stops a file from loading, and the load step it belongs
/// to.
pub(crate) struct Problem {
    pub(crate) step: LoadStep,
    pub(crate) message: String,
}

/// The SHA-256 of `bytes` in lower-case hex.
pub fn sha256_hex(bytes: &[u8]) -> String {
    use std::fmt::Write as _;
    Sha256::digest(bytes)
        .iter()
        .fold(String::with_capacity(64), |mut hex, byte| {
            // Writing to a String does not fail.
            let _ = write!(hex, "{byte:02x}");
            hex
        })
}

/// Reads a plugin file, or says every problem that stops it from being
/// installed (FR-PLUGIN-013, FR-PLUGIN-090, FR-PLUGIN-091).
pub fn inspect(bytes: &[u8]) -> Result<Inspected, Vec<String>> {
    inspect_steps(bytes).map_err(|problems| {
        problems
            .into_iter()
            .map(|problem| problem.message)
            .collect()
    })
}

/// [`inspect`], with each problem's load step.
#[expect(
    clippy::too_many_lines,
    reason = "validates manifest, host imports, own-package triggers, exports, and background transparency in one pass"
)]
pub(crate) fn inspect_steps(bytes: &[u8]) -> Result<Inspected, Vec<Problem>> {
    let problem = |step, message: String| Problem { step, message };
    let manifest = read_manifest(bytes)
        .map_err(|error| vec![problem(LoadStep::Manifest, error.to_string())])?;
    if !manifest.host_supported() {
        return Err(vec![problem(
            LoadStep::Manifest,
            format!(
                "The plugin needs the host `{}`; this server provides {}.",
                manifest.plugin.host,
                SUPPORTED_HOSTS.join(", ")
            ),
        )]);
    }

    let (resolve, world) = match wit_component::decode(bytes) {
        Ok(DecodedWasm::Component(resolve, world)) => (resolve, world),
        Ok(DecodedWasm::WitPackage(..)) => {
            return Err(vec![problem(
                LoadStep::Types,
                "The file is a WIT package, not a component.".to_owned(),
            )]);
        }
        Err(error) => {
            return Err(vec![problem(
                LoadStep::Types,
                format!("The component's types cannot be read: {error:#}"),
            )]);
        }
    };
    let world = &resolve.worlds[world];

    let mut problems = Vec::new();
    let mut package: Option<PackageId> = None;
    let mut trigger_signatures = Vec::new();
    let mut triggers_interface: Option<String> = None;
    let mut imports_host_background = false;

    for (key, item) in &world.imports {
        match classify_import(&resolve, key, item) {
            ImportKind::Host { is_background } => {
                if is_background {
                    imports_host_background = true;
                }
            }
            ImportKind::Wasi | ImportKind::Type => {}
            ImportKind::OwnTriggers { id, full_name } => {
                if triggers_interface.is_some() {
                    problems.push(problem(
                        LoadStep::Types,
                        format!(
                            "The plugin imports `{full_name}`; a plugin may declare at most one `triggers` interface."
                        ),
                    ));
                    continue;
                }
                let interface = &resolve.interfaces[id];
                let Some(owner) = interface.package else {
                    problems.push(problem(
                        LoadStep::Types,
                        format!("The plugin imports `{full_name}`, which belongs to no package."),
                    ));
                    continue;
                };
                match package {
                    None => package = Some(owner),
                    Some(first) if first != owner => {
                        problems.push(problem(
                            LoadStep::Types,
                            format!(
                                "The plugin imports `{full_name}` of another package than its other interfaces."
                            ),
                        ));
                        continue;
                    }
                    Some(_) => {}
                }
                triggers_interface = Some(full_name.clone());
                for function in interface.functions.values() {
                    match trigger_signature(&resolve, &full_name, function) {
                        Ok(sig) => trigger_signatures.push(sig),
                        Err(why) => problems.push(problem(LoadStep::Types, why)),
                    }
                }
            }
            ImportKind::Refused(why) => problems.push(problem(LoadStep::Link, why)),
        }
    }

    let mut signatures = Vec::new();
    let mut background_interface: Option<String> = None;
    let mut validation_interface: Option<String> = None;
    for (key, item) in &world.exports {
        match item {
            WorldItem::Interface { id, .. } => {
                let interface = &resolve.interfaces[*id];
                let full_name = interface_name(&resolve, *id, key);
                let Some(owner) = interface.package else {
                    problems.push(problem(
                        LoadStep::Types,
                        format!("The plugin exports `{full_name}`, which belongs to no package."),
                    ));
                    continue;
                };
                let owner_name = &resolve.packages[owner].name;
                if owner_name.namespace == "planrs"
                    && owner_name.name == "plugin"
                    && interface.name.as_deref() == Some("validation")
                    && owner_name
                        .version
                        .as_ref()
                        .is_some_and(|version| version.major == 0 && version.minor == 1)
                {
                    if validation_interface.is_some() {
                        problems.push(problem(
                            LoadStep::Types,
                            format!(
                                "The plugin exports `{full_name}`; at most one `validation` interface is allowed."
                            ),
                        ));
                        continue;
                    }
                    if let Err(why) = check_validation_interface(&resolve, interface, &full_name) {
                        problems.push(problem(LoadStep::Types, why));
                    } else {
                        validation_interface = Some(full_name);
                    }
                    continue;
                }
                if matches!(owner_name.namespace.as_str(), "planrs" | "wasi") {
                    problems.push(problem(
                        LoadStep::Types,
                        format!(
                            "The plugin exports `{full_name}`, which is not its own interface."
                        ),
                    ));
                    continue;
                }
                match package {
                    None => package = Some(owner),
                    Some(first) if first != owner => {
                        problems.push(problem(
                            LoadStep::Types,
                            format!(
                                "The plugin exports `{full_name}` of another package than its other interface."
                            ),
                        ));
                        continue;
                    }
                    Some(_) => {}
                }
                match interface.name.as_deref() {
                    Some("queries") => {
                        for function in interface.functions.values() {
                            match signature(
                                &resolve,
                                &full_name,
                                PluginFunctionKind::Query,
                                function,
                            ) {
                                Ok(signature) => signatures.push(signature),
                                Err(why) => problems.push(problem(LoadStep::Types, why)),
                            }
                        }
                    }
                    Some("commands") => {
                        for function in interface.functions.values() {
                            match signature(
                                &resolve,
                                &full_name,
                                PluginFunctionKind::Command,
                                function,
                            ) {
                                Ok(signature) => signatures.push(signature),
                                Err(why) => problems.push(problem(LoadStep::Types, why)),
                            }
                        }
                    }
                    Some("background") => {
                        if background_interface.is_some() {
                            problems.push(problem(
                                LoadStep::Types,
                                format!(
                                    "The plugin exports `{full_name}`; at most one `background` activity is allowed."
                                ),
                            ));
                            continue;
                        }
                        if let Err(why) = check_background_interface(&resolve, interface, &full_name)
                        {
                            problems.push(problem(LoadStep::Types, why));
                        } else {
                            background_interface = Some(full_name);
                        }
                    }
                    _ => {
                        problems.push(problem(
                            LoadStep::Types,
                            format!(
                                "The plugin exports `{full_name}`; a plugin exports only `queries`, `commands`, and at most one `background`."
                            ),
                        ));
                    }
                }
            }
            WorldItem::Function(function) => problems.push(problem(
                LoadStep::Types,
                format!(
                    "The plugin exports the function `{}` outside `queries`, `commands`, and `background`.",
                    function.name
                ),
            )),
            WorldItem::Type { .. } => {}
        }
    }

    // Queries first; within each interface, the WIT's order.
    signatures.sort_by_key(|signature| signature.kind == PluginFunctionKind::Command);
    let mut names = BTreeSet::new();
    for signature in &signatures {
        if !names.insert(signature.name.as_str()) {
            problems.push(problem(
                LoadStep::Types,
                format!(
                    "Two functions are named `{}` in automations; each needs a name of its own.",
                    signature.name
                ),
            ));
        }
    }
    let mut trigger_names = BTreeSet::new();
    for trigger in &trigger_signatures {
        if !trigger_names.insert(trigger.name.as_str()) {
            problems.push(problem(
                LoadStep::Types,
                format!(
                    "Two triggers are named `{}` in automations; each needs a name of its own.",
                    trigger.name
                ),
            ));
        }
    }

    // Strict manifest <-> WIT background transparency (`FR-PLUGIN-090`, `FR-PLUGIN-091`).
    let uses_background_wit =
        background_interface.is_some() || imports_host_background || triggers_interface.is_some();
    if uses_background_wit && !manifest.has_background() {
        problems.push(problem(
            LoadStep::Manifest,
            "The plugin uses a background activity or triggers, which its manifest must declare under `[sandbox.background]`."
                .to_owned(),
        ));
    }
    if manifest.has_background() && background_interface.is_none() {
        problems.push(problem(
            LoadStep::Types,
            "The manifest declares `[sandbox.background]`, but the plugin exports no `background` interface with `run: func() -> result<_, string>`."
                .to_owned(),
        ));
    }
    if triggers_interface.is_some() && background_interface.is_none() {
        problems.push(problem(
            LoadStep::Types,
            "The plugin imports `triggers`, which requires exporting a `background` activity."
                .to_owned(),
        ));
    }

    if !problems.is_empty() {
        problems.sort_by_key(|problem| problem.step);
        return Err(problems);
    }

    let functions = signatures
        .iter()
        .map(|signature| catalog_function(&manifest, signature))
        .collect();
    let triggers = trigger_signatures
        .iter()
        .map(|trigger| catalog_trigger(&manifest, trigger))
        .collect();
    let has_background = background_interface.is_some();
    let has_validation = validation_interface.is_some();
    Ok(Inspected {
        sha256: sha256_hex(bytes),
        manifest,
        functions,
        triggers,
        has_background,
        has_validation,
        signatures,
        trigger_signatures,
        background_interface,
        validation_interface,
    })
}

enum ImportKind {
    Host {
        is_background: bool,
    },
    Wasi,
    Type,
    OwnTriggers {
        id: wit_parser::InterfaceId,
        full_name: String,
    },
    Refused(String),
}

/// An interface's full name (`ns:package/name@version`), or the name it is
/// imported or exported under when it has none of its own.
fn interface_name(resolve: &Resolve, id: wit_parser::InterfaceId, key: &WorldKey) -> String {
    let interface = &resolve.interfaces[id];
    match (interface.package, interface.name.as_deref(), key) {
        (Some(package), Some(name), _) => resolve.id_of_name(package, name),
        (_, _, WorldKey::Name(name)) => name.clone(),
        _ => "an unnamed interface".to_owned(),
    }
}

/// Classifies an import into allowed host/WASI/own-triggers or a refusal reason.
fn classify_import(resolve: &Resolve, key: &WorldKey, item: &WorldItem) -> ImportKind {
    match item {
        WorldItem::Interface { id, .. } => {
            let interface = &resolve.interfaces[*id];
            let name = interface_name(resolve, *id, key);
            let Some(package_id) = interface.package else {
                return ImportKind::Refused(format!(
                    "The plugin imports `{name}`, which planrs does not provide."
                ));
            };
            let package = &resolve.packages[package_id].name;
            let version = |major: u64, minor: u64| {
                package
                    .version
                    .as_ref()
                    .is_some_and(|version| version.major == major && version.minor == minor)
            };
            let short_name = interface.name.as_deref().unwrap_or_default();
            if package.namespace == "planrs" && package.name == "plugin" {
                if version(0, 1) && HOST_INTERFACES.contains(&short_name) {
                    return ImportKind::Host {
                        is_background: short_name == "background",
                    };
                }
                return ImportKind::Refused(format!(
                    "The plugin imports `{name}`, which planrs does not provide."
                ));
            }
            if package.namespace == "wasi"
                && WASI_PACKAGES.contains(&package.name.as_str())
                && version(0, 2)
            {
                return ImportKind::Wasi;
            }
            if short_name == "triggers" && !matches!(package.namespace.as_str(), "planrs" | "wasi")
            {
                return ImportKind::OwnTriggers {
                    id: *id,
                    full_name: name,
                };
            }
            ImportKind::Refused(format!(
                "The plugin imports `{name}`, which planrs does not provide."
            ))
        }
        WorldItem::Function(function) => ImportKind::Refused(format!(
            "The plugin imports the function `{}`, which planrs does not provide.",
            function.name
        )),
        WorldItem::Type { .. } => ImportKind::Type,
    }
}

/// Validates an exported `planrs:plugin/validation@0.1.0` interface
/// (`FR-PLUGIN-035`): must expose strictly one freestanding function
/// `validate-settings: func() -> list<setting-problem>` where `setting-problem`
/// is `record { key: string, message: string }`.
fn check_validation_interface(
    resolve: &Resolve,
    interface: &wit_parser::Interface,
    full_name: &str,
) -> Result<(), String> {
    if interface.functions.len() != 1 {
        return Err(format!(
            "The validation interface `{full_name}` must export only `validate-settings: func() -> list<setting-problem>`."
        ));
    }
    let Some(validate) = interface.functions.get("validate-settings") else {
        return Err(format!(
            "The validation interface `{full_name}` must export `validate-settings: func() -> list<setting-problem>`."
        ));
    };
    if !matches!(validate.kind, FunctionKind::Freestanding) || !validate.params.is_empty() {
        return Err(format!(
            "The validation function `validate-settings` in `{full_name}` must take no parameters."
        ));
    }
    let returns = returns_of(resolve, validate.result.as_ref()).map_err(|what| {
        format!("The validation function `validate-settings` in `{full_name}` uses {what}.")
    })?;
    let valid_shape = match returns {
        Returns::Value(Shape::List(item)) => match *item {
            Shape::Record(fields) => {
                fields.len() == 2
                    && fields.iter().any(|field| {
                        field.wit_name == "key" && matches!(field.shape, Shape::String)
                    })
                    && fields.iter().any(|field| {
                        field.wit_name == "message" && matches!(field.shape, Shape::String)
                    })
            }
            _ => false,
        },
        _ => false,
    };
    if !valid_shape {
        return Err(format!(
            "The validation function `validate-settings` in `{full_name}` must return `list<setting-problem>` (`record {{ key: string, message: string }}`)."
        ));
    }
    Ok(())
}

/// Validates an exported `background` interface (`FR-PLUGIN-090`): must expose
/// strictly one freestanding function `run: func() -> result<_, string>`.
fn check_background_interface(
    resolve: &Resolve,
    interface: &wit_parser::Interface,
    full_name: &str,
) -> Result<(), String> {
    if interface.functions.len() != 1 {
        return Err(format!(
            "The background interface `{full_name}` must export only `run: func() -> result<_, string>` (at most one background activity is allowed)."
        ));
    }
    let Some(run) = interface.functions.get("run") else {
        return Err(format!(
            "The background interface `{full_name}` must export `run: func() -> result<_, string>`."
        ));
    };
    if !matches!(run.kind, FunctionKind::Freestanding) || !run.params.is_empty() {
        return Err(format!(
            "The background entrypoint `run` in `{full_name}` must take no parameters."
        ));
    }
    let returns = returns_of(resolve, run.result.as_ref())
        .map_err(|what| format!("The background entrypoint `run` in `{full_name}` uses {what}."))?;
    if !matches!(
        returns,
        Returns::Result {
            ok: None,
            err: Some(Shape::String)
        }
    ) {
        return Err(format!(
            "The background entrypoint `run` in `{full_name}` must return `result<_, string>`."
        ));
    }
    Ok(())
}

/// Validates one imported trigger function (`FR-PLUGIN-090`): freestanding,
/// returns nothing, and takes 0 parameters or 1 `record` parameter mapped to
/// automation types.
fn trigger_signature(
    resolve: &Resolve,
    interface: &str,
    function: &wit_parser::Function,
) -> Result<TriggerSignature, String> {
    let refused = |what: String| {
        format!(
            "The trigger `{}` uses {what}, which automations cannot use.",
            function.name
        )
    };
    if !matches!(function.kind, FunctionKind::Freestanding) {
        return Err(refused("a resource or an async function".to_owned()));
    }
    if function.result.is_some() {
        return Err(format!(
            "The trigger `{}` must not return a value.",
            function.name
        ));
    }
    let (params, payload) = match function.params.as_slice() {
        [] => (Vec::new(), None),
        [only] => {
            let shape = shape_of(resolve, &only.ty, 0).map_err(refused)?;
            if matches!(shape, Shape::Record(_)) {
                (Vec::new(), Some(shape))
            } else {
                (
                    vec![Param {
                        wit_name: only.name.clone(),
                        name: snake(&only.name),
                        shape,
                    }],
                    None,
                )
            }
        }
        [leading @ .., last] => {
            let params = leading
                .iter()
                .map(|param| {
                    Ok(Param {
                        wit_name: param.name.clone(),
                        name: snake(&param.name),
                        shape: shape_of(resolve, &param.ty, 0).map_err(&refused)?,
                    })
                })
                .collect::<Result<Vec<_>, String>>()?;
            let last_shape = shape_of(resolve, &last.ty, 0).map_err(refused)?;
            if !matches!(last_shape, Shape::Record(_)) {
                return Err(format!(
                    "The trigger `{}` takes {} parameters; its last parameter must be a `record` event payload.",
                    function.name,
                    function.params.len()
                ));
            }
            (params, Some(last_shape))
        }
    };
    Ok(TriggerSignature {
        interface: interface.to_owned(),
        wit_name: function.name.clone(),
        name: snake(&function.name),
        params,
        payload,
    })
}

/// The signature of one exported function, or why its types do not map.
fn signature(
    resolve: &Resolve,
    interface: &str,
    kind: PluginFunctionKind,
    function: &wit_parser::Function,
) -> Result<Signature, String> {
    let refused = |what: String| {
        format!(
            "The function `{}` uses {what}, which automations cannot use.",
            function.name
        )
    };
    if !matches!(function.kind, FunctionKind::Freestanding) {
        return Err(refused("a resource or an async function".to_owned()));
    }
    let params = function
        .params
        .iter()
        .map(|param| {
            Ok(Param {
                wit_name: param.name.clone(),
                name: snake(&param.name),
                shape: shape_of(resolve, &param.ty, 0).map_err(&refused)?,
            })
        })
        .collect::<Result<Vec<_>, String>>()?;
    let returns = returns_of(resolve, function.result.as_ref()).map_err(refused)?;
    Ok(Signature {
        interface: interface.to_owned(),
        wit_name: function.name.clone(),
        name: snake(&function.name),
        kind,
        params,
        returns,
    })
}

/// The catalog entry of one function, with the manifest's docs.
fn catalog_function(manifest: &Manifest, signature: &Signature) -> PluginFunction {
    let docs = manifest.docs.functions.get(&signature.wit_name);
    PluginFunction {
        name: signature.name.clone(),
        wit_name: signature.wit_name.clone(),
        kind: signature.kind,
        about: docs.map_or_default(|docs| docs.about.clone()),
        params: signature
            .params
            .iter()
            .map(|param| PluginParam {
                name: param.name.clone(),
                ty: param.shape.dsl_type(),
                about: docs
                    .and_then(|docs| docs.params.get(&param.wit_name))
                    .cloned()
                    .unwrap_or_default(),
            })
            .collect(),
        returns: signature.returns.dsl_type(),
        fields: docs.map_or_default(|docs| docs.fields.clone()),
    }
}

/// The catalog entry of one trigger, with the manifest's docs.
fn catalog_trigger(manifest: &Manifest, trigger: &TriggerSignature) -> PluginTrigger {
    let docs = manifest.docs.triggers.get(&trigger.wit_name);
    PluginTrigger {
        name: trigger.name.clone(),
        wit_name: trigger.wit_name.clone(),
        about: docs.map_or_default(|docs| docs.about.clone()),
        params: trigger
            .params
            .iter()
            .map(|param| PluginParam {
                name: param.name.clone(),
                ty: param.shape.dsl_type(),
                about: docs
                    .and_then(|docs| docs.params.get(&param.wit_name))
                    .cloned()
                    .unwrap_or_default(),
            })
            .collect(),
        payload: trigger.dsl_type(),
        fields: docs.map_or_default(|docs| docs.fields.clone()),
    }
}
