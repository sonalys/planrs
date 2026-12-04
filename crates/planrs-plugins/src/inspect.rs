//! Reading a plugin file (FR-PLUGIN-010, FR-PLUGIN-013, FR-PLUGIN-071): its
//! SHA-256, its manifest, the imports it needs, and its functions typed in
//! the automation language's types.
//!
//! A plugin exports at most two interfaces of its own package, `queries`
//! and `commands`, and imports only what the host provides:
//! `planrs:plugin/*@0.1.x` and WASI 0.2's `cli`, `io`, `clocks`, `random`,
//! `filesystem`, and `sockets` (all locked down by the runtime).

use std::collections::BTreeSet;

use planrs_automation::plugins::{PluginFunction, PluginFunctionKind, PluginParam};
use serde::Serialize;
use sha2::{Digest, Sha256};
use wit_component::DecodedWasm;
use wit_parser::{FunctionKind, Resolve, WorldItem, WorldKey};

use crate::manifest::{Manifest, SUPPORTED_HOSTS, read_manifest};
use crate::runtime::LoadStep;
use crate::shape::{Param, Signature, returns_of, shape_of, snake};

/// The host interfaces a plugin may import from `planrs:plugin@0.1.x`.
const HOST_INTERFACES: &[&str] = &["types", "config", "storage", "log", "http"];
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
    /// What the runtime needs to call them.
    #[serde(skip)]
    pub(crate) signatures: Vec<Signature>,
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
/// installed (FR-PLUGIN-013).
pub fn inspect(bytes: &[u8]) -> Result<Inspected, Vec<String>> {
    inspect_steps(bytes).map_err(|problems| {
        problems
            .into_iter()
            .map(|problem| problem.message)
            .collect()
    })
}

/// [`inspect`], with each problem's load step.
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
    for (key, item) in &world.imports {
        if let Some(why) = refused_import(&resolve, key, item) {
            problems.push(problem(LoadStep::Link, why));
        }
    }

    let mut signatures = Vec::new();
    let mut package = None;
    for (key, item) in &world.exports {
        match item {
            WorldItem::Interface { id, .. } => {
                let interface = &resolve.interfaces[*id];
                let full_name = interface_name(&resolve, *id, key);
                let kind = match interface.name.as_deref() {
                    Some("queries") => PluginFunctionKind::Query,
                    Some("commands") => PluginFunctionKind::Command,
                    _ => {
                        problems.push(problem(
                            LoadStep::Types,
                            format!(
                                "The plugin exports `{full_name}`; a plugin exports only `queries` and `commands`."
                            ),
                        ));
                        continue;
                    }
                };
                let Some(owner) = interface.package else {
                    problems.push(problem(
                        LoadStep::Types,
                        format!("The plugin exports `{full_name}`, which belongs to no package."),
                    ));
                    continue;
                };
                let owner_name = &resolve.packages[owner].name;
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
                for function in interface.functions.values() {
                    match signature(&resolve, &full_name, kind, function) {
                        Ok(signature) => signatures.push(signature),
                        Err(why) => problems.push(problem(LoadStep::Types, why)),
                    }
                }
            }
            WorldItem::Function(function) => problems.push(problem(
                LoadStep::Types,
                format!(
                    "The plugin exports the function `{}` outside `queries` and `commands`.",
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
    if !problems.is_empty() {
        problems.sort_by_key(|problem| problem.step);
        return Err(problems);
    }

    let functions = signatures
        .iter()
        .map(|signature| catalog_function(&manifest, signature))
        .collect();
    Ok(Inspected {
        sha256: sha256_hex(bytes),
        manifest,
        functions,
        signatures,
    })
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

/// Why an import is refused, if it is.
fn refused_import(resolve: &Resolve, key: &WorldKey, item: &WorldItem) -> Option<String> {
    match item {
        WorldItem::Interface { id, .. } => {
            let interface = &resolve.interfaces[*id];
            let name = interface_name(resolve, *id, key);
            let allowed = interface.package.is_some_and(|package| {
                let package = &resolve.packages[package].name;
                let version = |major: u64, minor: u64| {
                    package
                        .version
                        .as_ref()
                        .is_some_and(|version| version.major == major && version.minor == minor)
                };
                let short_name = interface.name.as_deref().unwrap_or_default();
                (package.namespace == "planrs"
                    && package.name == "plugin"
                    && version(0, 1)
                    && HOST_INTERFACES.contains(&short_name))
                    || (package.namespace == "wasi"
                        && WASI_PACKAGES.contains(&package.name.as_str())
                        && version(0, 2))
            });
            (!allowed)
                .then(|| format!("The plugin imports `{name}`, which planrs does not provide."))
        }
        WorldItem::Function(function) => Some(format!(
            "The plugin imports the function `{}`, which planrs does not provide.",
            function.name
        )),
        WorldItem::Type { .. } => None,
    }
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
