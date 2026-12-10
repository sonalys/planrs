//! What automations know of plugins (DR-0072, DR-0073): the catalog of the
//! enabled installations, each function typed in the language's own types,
//! and the answers a run is given for the calls it makes.
//!
//! Pure data: the server builds the catalog from the plugins it loaded
//! (`crates/planrs-plugins`), the browser receives it as JSON
//! (`GET /api/plugins/catalog`), and the checker, the completer, the
//! analysis, and a run read it alike.

use std::cell::RefCell;
use std::collections::BTreeMap;
use std::sync::{Arc, LazyLock, PoisonError, RwLock};

use rhai::{Array, Dynamic, Engine, EvalAltResult, ImmutableString, Position};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::dsl::Type;

/// The most distinct plugin calls one run makes (FR-AUTO-136).
pub const MAX_PLUGIN_CALLS: usize = 8;

/// The function a run calls in place of `<plugin>.function(arguments)`
/// (`crate::dsl::to_run`): a name no expression may write, as the checker
/// and the analysis refuse every name starting with `__`.
pub(crate) const CALL: &str = "__plugin";

/// The catalog every check, completion, analysis, and run reads unless it
/// is given one.
static CATALOG: LazyLock<RwLock<Arc<PluginCatalog>>> = LazyLock::new(RwLock::default);

/// Makes `catalog` the one every check, completion, analysis, and run reads
/// from now on (DR-0073): the server's, from the plugins it loaded, whenever
/// they change; the browser's, from the server, kept for offline editing
/// (FR-AUTO-134).
pub fn set_catalog(catalog: PluginCatalog) {
    *CATALOG.write().unwrap_or_else(PoisonError::into_inner) = Arc::new(catalog);
}

/// The catalog set last; an empty one before any.
#[must_use]
pub fn catalog() -> Arc<PluginCatalog> {
    Arc::clone(&CATALOG.read().unwrap_or_else(PoisonError::into_inner))
}

/// Whether a function only reads (an interface named `queries`) or acts
/// (`commands`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PluginFunctionKind {
    /// Reads: may be called anywhere in an expression.
    Query,
    /// Acts: only as the whole value of a Call action.
    Command,
}

/// One parameter of a plugin function.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PluginParam {
    /// Its name, in `snake_case`.
    pub name: String,
    #[serde(rename = "type")]
    pub ty: Type,
    /// One sentence on it, from the plugin's WIT; may be empty.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub about: String,
}

/// One function of an installation, as automations call it:
/// `<plugin id="<uuid>"/>.<name>(<params>)` (`DR-0095`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PluginFunction {
    /// Its name in automations, in `snake_case`: `current`, `get_issue`.
    pub name: String,
    /// Its name in the plugin's WIT, in `kebab-case`: `get-issue`.
    pub wit_name: String,
    pub kind: PluginFunctionKind,
    /// One sentence on what it does, from the plugin's WIT; may be empty.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub about: String,
    pub params: Vec<PluginParam>,
    /// The type it gives (a `result`'s value, an `option`'s inner type).
    pub returns: Type,
    /// The docs of the fields of the records it gives, by path
    /// (`temperature`, `days.high`); may be empty.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub fields: BTreeMap<String, String>,
}

/// One typed trigger event emitted by a plugin's persistent background
/// activity (`DR-0093`, `DR-0095`, `FR-PLUGIN-090`, `FR-AUTO-275`, `FR-AUTO-280`):
/// `<plugin id="<uuid>"/>.<name>` or `<plugin id="<uuid>"/>.<name>(<params>)`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PluginTrigger {
    /// Its name in automations, in `snake_case`: `health_changed`.
    pub name: String,
    /// Its name in the plugin's WIT, in `kebab-case`: `health-changed`.
    pub wit_name: String,
    /// One sentence on when it fires, from the plugin's WIT; may be empty.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub about: String,
    /// Typed input parameters accepted by this trigger (`FR-PLUGIN-090`, `FR-AUTO-280`).
    pub params: Vec<PluginParam>,
    /// The typed event payload (`Type::Record { fields }`; empty record for
    /// 0-payload triggers).
    pub payload: Type,
    /// The docs of the payload record's fields, by `snake_case` path; may be empty.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub fields: BTreeMap<String, String>,
}

/// Canonical JSON encoding of trigger input parameters (sorted by parameter name,
/// `FR-PLUGIN-099`, `FR-AUTO-280`).
#[must_use]
pub fn canonical_trigger_inputs(inputs: &BTreeMap<String, Value>) -> String {
    serde_json::to_string(inputs).unwrap_or_else(|_| "{}".to_owned())
}

/// Canonical projection entry stored in `document_automations.plugin_trigger_subscriptions`
/// (`DR-0093`, `DR-0095`, `FR-PLUGIN-099`, `FR-AUTO-280`).
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub struct PluginTriggerSubscriptionKey {
    pub installation_id: String,
    pub trigger: String,
    /// Canonical JSON object string produced by [`canonical_trigger_inputs`].
    pub inputs_json: String,
}

impl PluginTriggerSubscriptionKey {
    /// Encodes this subscription key into a deterministic string for exact
    /// GIN-indexed lookup and deduplication.
    #[must_use]
    pub fn encode(&self) -> String {
        serde_json::to_string(self).unwrap_or_default()
    }

    /// Parses an encoded subscription key back into its components.
    #[must_use]
    pub fn decode(raw: &str) -> Option<Self> {
        serde_json::from_str(raw).ok()
    }
}

/// One enabled installation of a plugin (`DR-0095`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CatalogPlugin {
    /// The installation's immutable UUID (`DR-0095`, `FR-PLUGIN-101`).
    pub id: String,
    /// The installation's editable human-readable display name: "Weather".
    pub name: String,
    /// One sentence on the plugin.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub summary: String,
    pub functions: Vec<PluginFunction>,
    /// Typed triggers this installation's background activity can emit
    /// (empty when the plugin has no triggers or background activity is not
    /// allowed, `FR-PLUGIN-092`).
    pub triggers: Vec<PluginTrigger>,
}

/// Every installation automations may call, keyed by immutable UUID (`DR-0095`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct PluginCatalog {
    pub plugins: Vec<CatalogPlugin>,
}

impl PluginCatalog {
    /// The installation identified by UUID `id`.
    #[must_use]
    pub fn plugin(&self, id: &str) -> Option<&CatalogPlugin> {
        self.plugins.iter().find(|plugin| plugin.id == id)
    }

    /// The function `<installation_id>.<name>`.
    #[must_use]
    pub fn function(&self, installation_id: &str, name: &str) -> Option<&PluginFunction> {
        self.plugin(installation_id)?
            .functions
            .iter()
            .find(|function| function.name == name)
    }

    /// The trigger `<installation_id>.<name>` (`DR-0093`, `DR-0095`, `FR-AUTO-275`).
    #[must_use]
    pub fn trigger(&self, installation_id: &str, name: &str) -> Option<&PluginTrigger> {
        self.plugin(installation_id)?
            .triggers
            .iter()
            .find(|trigger| trigger.name == name)
    }
}

/// One call a run makes: the installation UUID, the function (its automation
/// name), and the arguments as JSON values (a time as milliseconds since the
/// Unix epoch, a place as `{ lat, lng }`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PluginCall {
    pub installation_id: String,
    pub function: String,
    pub args: Vec<Value>,
}

/// What a call answered: its value as JSON (as [`PluginCall`]'s arguments),
/// or why it failed, as a writer reads it.
pub type PluginAnswer = Result<Value, String>;

/// The answers a run is given, by call (DR-0073, DR-0096). A run that reaches
/// a call with no answer stops at it ([`crate::Round::Needs`] says which),
/// writing nothing; the server makes the call, records its duration in
/// microseconds, and runs it again.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PluginAnswers {
    answers: Vec<(PluginCall, PluginAnswer, u64)>,
}

impl PluginAnswers {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// The answer to `call`, if it was made.
    #[must_use]
    pub fn get(&self, call: &PluginCall) -> Option<&PluginAnswer> {
        self.answers
            .iter()
            .find(|(made, _, _)| made == call)
            .map(|(_, answer, _)| answer)
    }

    /// The answer to `call` together with its measured server execution
    /// duration in microseconds (`DR-0096`).
    #[must_use]
    pub fn get_timed(&self, call: &PluginCall) -> Option<(&PluginAnswer, u64)> {
        self.answers
            .iter()
            .find(|(made, _, _)| made == call)
            .map(|(_, answer, duration_us)| (answer, *duration_us))
    }

    /// The measured server execution duration in microseconds for `call`, if
    /// it was made (`DR-0096`).
    #[must_use]
    pub fn duration_us(&self, call: &PluginCall) -> Option<u64> {
        self.answers
            .iter()
            .find(|(made, _, _)| made == call)
            .map(|(_, _, duration_us)| *duration_us)
    }

    /// Keeps the answer to `call`, replacing one kept before (zero recorded
    /// duration; see [`Self::insert_timed`] to record measured server latency).
    pub fn insert(&mut self, call: PluginCall, answer: PluginAnswer) {
        self.insert_timed(call, answer, 0);
    }

    /// Keeps the answer to `call` along with its measured server latency in
    /// microseconds (`DR-0096`), replacing one kept before.
    pub fn insert_timed(&mut self, call: PluginCall, answer: PluginAnswer, duration_us: u64) {
        match self.answers.iter_mut().find(|(made, _, _)| *made == call) {
            Some((_, kept, kept_duration)) => {
                *kept = answer;
                *kept_duration = duration_us;
            }
            None => self.answers.push((call, answer, duration_us)),
        }
    }

    /// How many distinct calls were made.
    #[must_use]
    pub fn len(&self) -> usize {
        self.answers.len()
    }

    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.answers.is_empty()
    }

    /// The calls made, in the order they were.
    pub fn calls(&self) -> impl Iterator<Item = &PluginCall> {
        self.answers.iter().map(|(call, _, _)| call)
    }

    /// The calls made of functions `catalog` holds as commands, in the
    /// order they were (FR-AUTO-138).
    #[must_use]
    pub fn commands(&self, catalog: &PluginCatalog) -> Vec<PluginCall> {
        self.calls()
            .filter(|call| {
                catalog
                    .function(&call.installation_id, &call.function)
                    .is_some_and(|function| function.kind == PluginFunctionKind::Command)
            })
            .cloned()
            .collect()
    }
}

impl PluginCall {
    /// How a writer reads it using `catalog`'s live installation name (e.g.
    /// `Weather.current`), falling back to `a missing plugin.<function>`.
    #[must_use]
    pub fn display_name(&self, catalog: &PluginCatalog) -> String {
        let label = catalog
            .plugin(&self.installation_id)
            .map_or("a missing plugin", |plugin| plugin.name.as_str());
        format!("{label}.{}", self.function)
    }

    /// How a writer reads it against the global catalog (`DR-0095`).
    #[must_use]
    pub fn name(&self) -> String {
        self.display_name(&catalog())
    }
}

/// What stopped a run at a plugin call (DR-0073).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Stop {
    /// A call it has no answer for: it writes nothing (FR-AUTO-135).
    Needs(PluginCall),
    /// Why the run fails, as a writer reads it (FR-AUTO-137).
    Failed(String),
}

impl Stop {
    fn message(&self) -> String {
        match self {
            Self::Needs(call) => format!("{}: waits for the plugin's answer", call.name()),
            Self::Failed(why) => why.clone(),
        }
    }
}

/// One plugin call resolved (or failed) during the evaluation of a traced step
/// (`DR-0096`).
#[derive(Debug, Clone)]
pub(crate) struct RecordedPluginCall {
    pub(crate) display_name: String,
    pub(crate) params: BTreeMap<String, Value>,
    pub(crate) output: Option<Value>,
    pub(crate) error: Option<String>,
    pub(crate) duration_us: u64,
}

/// The plugin calls of the run on this thread: the catalog and the answers
/// it was given, the distinct calls it reached, whether it is evaluating a
/// Call action's value, completed calls in the current traced step, and what
/// stopped it.
struct Session {
    catalog: PluginCatalog,
    answers: PluginAnswers,
    reached: Vec<PluginCall>,
    in_call: bool,
    step_calls: Vec<RecordedPluginCall>,
    stop: Option<Stop>,
}

thread_local! {
    /// None outside a run: a call then fails.
    static SESSION: RefCell<Option<Session>> = const { RefCell::new(None) };
}

/// Clears completed plugin calls tracked for the current traced step.
pub(crate) fn clear_step_calls() {
    SESSION.with_borrow_mut(|session| {
        if let Some(session) = session.as_mut() {
            session.step_calls.clear();
        }
    });
}

/// Takes completed plugin calls recorded during the current traced step.
pub(crate) fn take_step_calls() -> Vec<RecordedPluginCall> {
    SESSION.with_borrow_mut(|session| {
        session
            .as_mut()
            .map_or_else(Vec::new, |session| std::mem::take(&mut session.step_calls))
    })
}

/// Runs `body` as a run given `catalog` and `answers`: each plugin call it
/// evaluates is answered from them, and the first that cannot be stops it.
/// What stopped it comes back beside what `body` gave, which is then not
/// to be trusted (a list function could have read the error as a value).
pub(crate) fn with_answers<T>(
    catalog: &PluginCatalog,
    answers: &PluginAnswers,
    body: impl FnOnce() -> T,
) -> (T, Option<Stop>) {
    /// Puts back what the thread had however the run ends, a caught panic
    /// too.
    struct Restore(Option<Session>);
    impl Drop for Restore {
        fn drop(&mut self) {
            SESSION.set(self.0.take());
        }
    }
    let restore = Restore(SESSION.replace(Some(Session {
        catalog: catalog.clone(),
        answers: answers.clone(),
        reached: Vec::new(),
        in_call: false,
        step_calls: Vec::new(),
        stop: None,
    })));
    let given = body();
    let stop =
        SESSION.with_borrow_mut(|session| session.as_mut().and_then(|session| session.stop.take()));
    drop(restore);
    (given, stop)
}

/// Runs `body` as the evaluation of a Call action's value, where a command
/// may be called (FR-AUTO-131).
pub(crate) fn in_call_action<T>(body: impl FnOnce() -> T) -> T {
    fn set(in_call: bool) {
        SESSION.with_borrow_mut(|session| {
            if let Some(session) = session.as_mut() {
                session.in_call = in_call;
            }
        });
    }
    struct Leave;
    impl Drop for Leave {
        fn drop(&mut self) {
            set(false);
        }
    }
    set(true);
    let _leave = Leave;
    body()
}

/// Registers the function a run calls in place of `<plugin>.function(…)`.
pub(crate) fn register(engine: &mut Engine) {
    engine.register_fn(
        CALL,
        |installation_id: ImmutableString,
         function: ImmutableString,
         args: Array|
         -> Result<Dynamic, Box<EvalAltResult>> {
            call(&installation_id, &function, &args).map_err(|why| {
                Box::new(EvalAltResult::ErrorTerminated(
                    Dynamic::from(why),
                    Position::NONE,
                ))
            })
        },
    );
}

/// The answer to `<plugin>.function(args)` in the run on this thread, typed
/// as the function's result; why the run stops there otherwise.
fn call(installation_id: &str, function: &str, args: &[Dynamic]) -> Result<Dynamic, String> {
    SESSION.with_borrow_mut(|session| {
        let Some(session) = session.as_mut() else {
            let label = catalog().plugin(installation_id).map_or_else(
                || "a missing plugin".to_owned(),
                |plugin| plugin.name.clone(),
            );
            return Err(format!(
                "{label}.{function}: a plugin is called only in a run"
            ));
        };
        if let Some(stop) = &session.stop {
            return Err(stop.message());
        }
        session
            .answer(installation_id, function, args)
            .map_err(|stop| {
                let message = stop.message();
                session.stop = Some(stop);
                message
            })
    })
}

impl Session {
    fn answer(
        &mut self,
        installation_id: &str,
        function: &str,
        args: &[Dynamic],
    ) -> Result<Dynamic, Stop> {
        // FR-AUTO-137 (DR-0095): an installation turned off or removed fails
        // the run without leaking internal UUIDs.
        let Some(plugin) = self.catalog.plugin(installation_id) else {
            return Err(Stop::Failed(format!(
                "a missing plugin.{function}: this plugin is not installed or is off"
            )));
        };
        let named = format!("{}.{function}", plugin.name);
        let failed = |why: String| Stop::Failed(format!("{named}: {why}"));
        let Some(found) = plugin.functions.iter().find(|found| found.name == function) else {
            return Err(failed(format!(
                "{} has no function {function}",
                plugin.name
            )));
        };
        // FR-AUTO-131: a command only as a Call action's value.
        if found.kind == PluginFunctionKind::Command && !self.in_call {
            return Err(Stop::Failed(format!(
                "{named} acts: use it as a Call action"
            )));
        }
        if args.len() != found.params.len() {
            return Err(failed(format!(
                "takes {} arguments, not {}",
                found.params.len(),
                args.len()
            )));
        }
        let args = args
            .iter()
            .zip(&found.params)
            .map(|(arg, param)| crate::dsl::to_plugin(arg, &param.ty))
            .collect::<Result<Vec<_>, _>>()
            .map_err(failed)?;
        let named_params: BTreeMap<String, Value> = found
            .params
            .iter()
            .zip(&args)
            .map(|(param, val)| (param.name.clone(), val.clone()))
            .collect();
        let call = PluginCall {
            installation_id: installation_id.to_owned(),
            function: function.to_owned(),
            args,
        };
        // FR-AUTO-136: the same call is one call, made once. Only the first
        // evaluation of a distinct call charges server latency in the trace
        // waterfall (`FR-AUTO-289`).
        let first_reach = !self.reached.contains(&call);
        if first_reach {
            self.reached.push(call.clone());
        }
        let over = || {
            Stop::Failed(format!(
                "a run makes at most {MAX_PLUGIN_CALLS} plugin calls"
            ))
        };
        if self.reached.len() > MAX_PLUGIN_CALLS {
            let err = over();
            self.step_calls.push(RecordedPluginCall {
                display_name: named,
                params: named_params,
                output: None,
                error: Some(err.message()),
                duration_us: 0,
            });
            return Err(err);
        }
        match self.answers.get_timed(&call) {
            Some((Ok(value), duration_us)) => {
                let charged_us = if first_reach { duration_us } else { 0 };
                match crate::dsl::from_plugin(value, &found.returns) {
                    Ok(dynamic) => {
                        self.step_calls.push(RecordedPluginCall {
                            display_name: named,
                            params: named_params,
                            output: Some(value.clone()),
                            error: None,
                            duration_us: charged_us,
                        });
                        Ok(dynamic)
                    }
                    Err(why) => {
                        let stop = failed(format!("its answer {why}"));
                        self.step_calls.push(RecordedPluginCall {
                            display_name: named,
                            params: named_params,
                            output: None,
                            error: Some(stop.message()),
                            duration_us: charged_us,
                        });
                        Err(stop)
                    }
                }
            }
            Some((Err(why), duration_us)) => {
                let charged_us = if first_reach { duration_us } else { 0 };
                let stop = failed(why.clone());
                self.step_calls.push(RecordedPluginCall {
                    display_name: named,
                    params: named_params,
                    output: None,
                    error: Some(stop.message()),
                    duration_us: charged_us,
                });
                Err(stop)
            }
            None if self.answers.len() >= MAX_PLUGIN_CALLS => {
                let err = over();
                self.step_calls.push(RecordedPluginCall {
                    display_name: named,
                    params: named_params,
                    output: None,
                    error: Some(err.message()),
                    duration_us: 0,
                });
                Err(err)
            }
            None => {
                let stop = Stop::Needs(call);
                self.step_calls.push(RecordedPluginCall {
                    display_name: named,
                    params: named_params,
                    output: None,
                    error: Some(stop.message()),
                    duration_us: 0,
                });
                Err(stop)
            }
        }
    }
}

/// Test installation UUIDs for [`fixture`].
#[cfg(test)]
pub(crate) const WEATHER_ID: &str = "0190a000-0000-7000-8000-00000000f001";
#[cfg(test)]
pub(crate) const NOTES_ID: &str = "0190a000-0000-7000-8000-00000000f002";

/// A catalog for tests: `Weather` ([`WEATHER_ID`]), whose queries are
/// `current(at: place)`, `forecast(at: place, days: whole number)`, and
/// `since(at: place, from: time)`; and `Notes` ([`NOTES_ID`]), whose command
/// is `add(text)`.
#[cfg(test)]
pub(crate) fn fixture() -> PluginCatalog {
    let weather = serde_json::json!({
        "id": WEATHER_ID,
        "name": "Weather",
        "summary": "The weather where a place is.",
        "functions": [
            {
                "name": "current", "wit_name": "current", "kind": "query",
                "about": "The weather there now.",
                "params": [{ "name": "at", "type": { "type": "coordinates" } }],
                "returns": { "type": "record", "fields": {
                    "temperature": { "type": "float" },
                    "summary": { "type": "string" },
                    "observed_at": { "type": "time" }
                } },
                "fields": { "temperature": "Degrees Celsius." }
            },
            {
                "name": "forecast", "wit_name": "forecast", "kind": "query",
                "params": [
                    { "name": "at", "type": { "type": "coordinates" } },
                    { "name": "days", "type": { "type": "integer" } }
                ],
                "returns": { "type": "list", "item": { "type": "record", "fields": {
                    "high": { "type": "float" },
                    "low": { "type": "float" }
                } } }
            },
            {
                "name": "since", "wit_name": "since", "kind": "query",
                "params": [
                    { "name": "at", "type": { "type": "coordinates" } },
                    { "name": "from", "type": { "type": "time" } }
                ],
                "returns": { "type": "float" }
            }
        ],
        "triggers": []
    });
    let notes = serde_json::json!({
        "id": NOTES_ID,
        "name": "Notes",
        "functions": [{
            "name": "add", "wit_name": "add", "kind": "command",
            "about": "Adds a note.",
            "params": [{ "name": "text", "type": { "type": "string" } }],
            "returns": { "type": "record", "fields": { "id": { "type": "integer" } } }
        }],
        "triggers": []
    });
    PluginCatalog {
        plugins: vec![
            serde_json::from_value(weather).unwrap_or_else(|error| panic!("{error}")),
            serde_json::from_value(notes).unwrap_or_else(|error| panic!("{error}")),
        ],
    }
}
