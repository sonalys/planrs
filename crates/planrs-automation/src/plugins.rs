use std::cell::RefCell;
use std::collections::BTreeMap;
use std::sync::{Arc, LazyLock, PoisonError, RwLock};

use rhai::{Array, Dynamic, Engine, EvalAltResult, ImmutableString, Position};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::dsl::Type;
pub const MAX_PLUGIN_CALLS: usize = 8;
pub(crate) const CALL: &str = "__plugin";
static CATALOG: LazyLock<RwLock<Arc<PluginCatalog>>> = LazyLock::new(RwLock::default);
pub fn set_catalog(catalog: PluginCatalog) {
    *CATALOG.write().unwrap_or_else(PoisonError::into_inner) = Arc::new(catalog);
}
#[must_use]
pub fn catalog() -> Arc<PluginCatalog> {
    Arc::clone(&CATALOG.read().unwrap_or_else(PoisonError::into_inner))
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PluginFunctionKind {
    Query,
    Command,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PluginParam {
    pub name: String,
    #[serde(rename = "type")]
    pub ty: Type,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub about: String,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PluginFunction {
    pub name: String,
    pub wit_name: String,
    pub kind: PluginFunctionKind,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub about: String,
    pub params: Vec<PluginParam>,
    pub returns: Type,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub fields: BTreeMap<String, String>,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PluginTrigger {
    pub name: String,
    pub wit_name: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub about: String,
    pub params: Vec<PluginParam>,
    pub payload: Type,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub fields: BTreeMap<String, String>,
}
#[must_use]
pub fn canonical_trigger_inputs(inputs: &BTreeMap<String, Value>) -> String {
    serde_json::to_string(inputs).unwrap_or_else(|_| "{}".to_owned())
}
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub struct PluginTriggerSubscriptionKey {
    pub installation_id: String,
    pub trigger: String,
    pub inputs_json: String,
}

impl PluginTriggerSubscriptionKey {
    #[must_use]
    pub fn encode(&self) -> String {
        serde_json::to_string(self).unwrap_or_default()
    }
    #[must_use]
    pub fn decode(raw: &str) -> Option<Self> {
        serde_json::from_str(raw).ok()
    }
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CatalogPlugin {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub summary: String,
    pub functions: Vec<PluginFunction>,
    pub triggers: Vec<PluginTrigger>,
}
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct PluginCatalog {
    pub plugins: Vec<CatalogPlugin>,
}

impl PluginCatalog {
    #[must_use]
    pub fn plugin(&self, id: &str) -> Option<&CatalogPlugin> {
        self.plugins.iter().find(|plugin| plugin.id == id)
    }
    #[must_use]
    pub fn function(&self, installation_id: &str, name: &str) -> Option<&PluginFunction> {
        self.plugin(installation_id)?
            .functions
            .iter()
            .find(|function| function.name == name)
    }
    #[must_use]
    pub fn trigger(&self, installation_id: &str, name: &str) -> Option<&PluginTrigger> {
        self.plugin(installation_id)?
            .triggers
            .iter()
            .find(|trigger| trigger.name == name)
    }
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PluginCall {
    pub installation_id: String,
    pub function: String,
    pub args: Vec<Value>,
}
pub type PluginAnswer = Result<Value, String>;
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PluginAnswers {
    answers: Vec<(PluginCall, PluginAnswer, u64)>,
    user_names: BTreeMap<String, String>,
    group_members: BTreeMap<String, Vec<String>>,
}

impl PluginAnswers {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }
    #[must_use]
    pub fn get(&self, call: &PluginCall) -> Option<&PluginAnswer> {
        self.answers
            .iter()
            .find(|(made, _, _)| made == call)
            .map(|(_, answer, _)| answer)
    }
    #[must_use]
    pub fn get_timed(&self, call: &PluginCall) -> Option<(&PluginAnswer, u64)> {
        self.answers
            .iter()
            .find(|(made, _, _)| made == call)
            .map(|(_, answer, duration_us)| (answer, *duration_us))
    }
    #[must_use]
    pub fn duration_us(&self, call: &PluginCall) -> Option<u64> {
        self.answers
            .iter()
            .find(|(made, _, _)| made == call)
            .map(|(_, _, duration_us)| *duration_us)
    }
    pub fn insert(&mut self, call: PluginCall, answer: PluginAnswer) {
        self.insert_timed(call, answer, 0);
    }
    pub fn insert_timed(&mut self, call: PluginCall, answer: PluginAnswer, duration_us: u64) {
        match self.answers.iter_mut().find(|(made, _, _)| *made == call) {
            Some((_, kept, kept_duration)) => {
                *kept = answer;
                *kept_duration = duration_us;
            }
            None => self.answers.push((call, answer, duration_us)),
        }
    }
    #[must_use]
    pub fn len(&self) -> usize {
        self.answers.len()
    }

    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.answers.is_empty()
    }
    pub fn set_user_names(&mut self, users: BTreeMap<String, String>) {
        self.user_names = users;
    }
    #[must_use]
    pub const fn user_names(&self) -> &BTreeMap<String, String> {
        &self.user_names
    }
    pub fn set_group_members(&mut self, groups: BTreeMap<String, Vec<String>>) {
        self.group_members = groups;
    }
    #[must_use]
    pub const fn group_members(&self) -> &BTreeMap<String, Vec<String>> {
        &self.group_members
    }
    pub fn calls(&self) -> impl Iterator<Item = &PluginCall> {
        self.answers.iter().map(|(call, _, _)| call)
    }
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
    #[must_use]
    pub fn display_name(&self, catalog: &PluginCatalog) -> String {
        let label = catalog
            .plugin(&self.installation_id)
            .map_or("a missing plugin", |plugin| plugin.name.as_str());
        format!("{label}.{}", self.function)
    }
    #[must_use]
    pub fn name(&self) -> String {
        self.display_name(&catalog())
    }
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Stop {
    Needs(PluginCall),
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
#[derive(Debug, Clone)]
pub(crate) struct RecordedPluginCall {
    pub(crate) display_name: String,
    pub(crate) params: BTreeMap<String, Value>,
    pub(crate) output: Option<Value>,
    pub(crate) error: Option<String>,
    pub(crate) duration_us: u64,
}
struct Session {
    catalog: PluginCatalog,
    answers: PluginAnswers,
    reached: Vec<PluginCall>,
    in_call: bool,
    step_calls: Vec<RecordedPluginCall>,
    stop: Option<Stop>,
}

thread_local! {
    static SESSION: RefCell<Option<Session>> = const { RefCell::new(None) };
}
pub(crate) fn clear_step_calls() {
    SESSION.with_borrow_mut(|session| {
        if let Some(session) = session.as_mut() {
            session.step_calls.clear();
        }
    });
}
pub(crate) fn take_step_calls() -> Vec<RecordedPluginCall> {
    SESSION.with_borrow_mut(|session| {
        session
            .as_mut()
            .map_or_else(Vec::new, |session| std::mem::take(&mut session.step_calls))
    })
}
pub(crate) fn with_answers<T>(
    catalog: &PluginCatalog,
    answers: &PluginAnswers,
    body: impl FnOnce() -> T,
) -> (T, Option<Stop>) {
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
#[cfg(test)]
pub(crate) const WEATHER_ID: &str = "0190a000-0000-7000-8000-00000000f001";
#[cfg(test)]
pub(crate) const NOTES_ID: &str = "0190a000-0000-7000-8000-00000000f002";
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
