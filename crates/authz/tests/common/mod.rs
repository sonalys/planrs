#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::print_stdout,
    clippy::print_stderr,
    reason = "test support code reports and fails loudly"
)]
#![allow(dead_code)]

//! Shared conformance-suite runner.
//!
//! The same fixtures and assertions run against every storage adapter:
//! in-memory, gluesql (the offline/browser store), and PostgreSQL.

use std::{collections::BTreeSet, sync::Arc};

use authz::{Engine, Error, MemoryStore, Model, Object, RelationshipTuple, Subject, TupleStore};
use serde::Deserialize;

#[derive(Debug, Deserialize)]
pub(crate) struct TestFile {
    #[serde(default)]
    pub tests: Vec<TestCase>,
}

#[derive(Debug, Deserialize)]
pub(crate) struct TestCase {
    pub name: String,
    #[serde(default)]
    pub stages: Vec<Stage>,
}

#[derive(Debug, Deserialize)]
pub(crate) struct Stage {
    pub model: String,
    #[serde(default)]
    pub tuples: Vec<TupleYaml>,
    #[serde(default, rename = "checkAssertions")]
    pub check_assertions: Vec<CheckAssertion>,
    #[serde(default, rename = "listObjectsAssertions")]
    pub list_objects_assertions: Vec<ListObjectsAssertion>,
    #[serde(default, rename = "listUsersAssertions")]
    pub list_users_assertions: Vec<ListUsersAssertion>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct TupleYaml {
    pub user: String,
    pub relation: String,
    pub object: String,
}

impl From<&TupleYaml> for RelationshipTuple {
    fn from(tuple: &TupleYaml) -> Self {
        Self {
            user: tuple.user.clone(),
            relation: tuple.relation.clone(),
            object: tuple.object.clone(),
        }
    }
}

impl Stage {
    pub(crate) fn relationship_tuples(&self) -> Vec<RelationshipTuple> {
        self.tuples.iter().map(RelationshipTuple::from).collect()
    }
}

#[derive(Debug, Deserialize)]
pub(crate) struct CheckAssertion {
    #[serde(default)]
    pub name: Option<String>,
    pub tuple: TupleYaml,
    #[serde(default, rename = "contextualTuples")]
    pub contextual_tuples: Vec<TupleYaml>,
    #[serde(default)]
    pub expectation: Option<bool>,
    #[serde(default, rename = "errorCode")]
    pub error_code: Option<i32>,
}

#[derive(Debug, Deserialize)]
pub(crate) struct ListObjectsRequest {
    pub user: String,
    #[serde(rename = "type")]
    pub object_type: String,
    pub relation: String,
}

#[derive(Debug, Deserialize)]
pub(crate) struct ListObjectsAssertion {
    pub request: ListObjectsRequest,
    #[serde(default, rename = "contextualTuples")]
    pub contextual_tuples: Vec<TupleYaml>,
    #[serde(default)]
    pub expectation: Option<Vec<String>>,
    #[serde(default, rename = "errorCode")]
    pub error_code: Option<i32>,
}

#[derive(Debug, Deserialize)]
pub(crate) struct ListUsersRequest {
    #[serde(default)]
    pub filters: Vec<String>,
    pub object: String,
    pub relation: String,
}

#[derive(Debug, Deserialize)]
pub(crate) struct ListUsersAssertion {
    pub request: ListUsersRequest,
    #[serde(default, rename = "contextualTuples")]
    pub contextual_tuples: Vec<TupleYaml>,
    #[serde(default)]
    pub expectation: Option<Vec<String>>,
    #[serde(default, rename = "errorCode")]
    pub error_code: Option<i32>,
}

pub(crate) struct Fixture {
    pub file_name: String,
    pub case: TestCase,
}

/// Load every YAML fixture.
pub(crate) fn load_fixtures() -> Vec<Fixture> {
    let directory = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures");
    let entries = std::fs::read_dir(directory).expect("fixtures directory exists");
    let mut fixtures = Vec::new();
    for entry in entries {
        let path = entry.expect("readable fixture entry").path();
        if path.extension().and_then(|extension| extension.to_str()) != Some("yaml") {
            continue;
        }
        let content = std::fs::read_to_string(&path)
            .unwrap_or_else(|error| panic!("failed to read {}: {error}", path.display()));
        let test_file: TestFile = serde_yaml_ng::from_str(&content)
            .unwrap_or_else(|error| panic!("failed to parse {}: {error}", path.display()));
        let file_name = path.file_name().unwrap().to_string_lossy().to_string();
        for case in test_file.tests {
            fixtures.push(Fixture {
                file_name: file_name.clone(),
                case,
            });
        }
    }
    fixtures
}

/// Build an engine for a stage from a store snapshot.
pub(crate) fn build_engine(stage: &Stage, store: Arc<dyn TupleStore>) -> Engine {
    let model = Model::parse(&stage.model).unwrap_or_else(|error| {
        panic!("model failed to parse: {error}");
    });
    Engine::with_store(model, store).unwrap()
}

/// Run one stage against an engine and return human-readable failures.
pub(crate) fn run_stage(
    file_name: &str,
    case_name: &str,
    stage_index: usize,
    stage: &Stage,
    engine: &Engine,
    assertions: &mut usize,
) -> Vec<String> {
    let mut failures = Vec::new();

    for assertion in &stage.check_assertions {
        *assertions += 1;
        let label = format!(
            "{file_name} / {case_name} / stage {stage_index} / check {}",
            assertion.name.as_deref().unwrap_or("unnamed")
        );
        let subject = match Subject::parse(&assertion.tuple.user) {
            Ok(subject) => subject,
            Err(error) => {
                failures.push(format!("{label}: invalid subject: {error}"));
                continue;
            }
        };
        let object = match Object::parse(&assertion.tuple.object) {
            Ok(object) => object,
            Err(error) => {
                failures.push(format!("{label}: invalid object: {error}"));
                continue;
            }
        };
        let result = engine.check_with_tuples(
            &subject,
            &assertion.tuple.relation,
            &object,
            &contextual(&assertion.contextual_tuples),
        );
        if assertion.error_code == Some(2002) {
            if !matches!(&result, Err(error) if is_too_complex(error)) {
                failures.push(format!(
                    "{label}: expected resolution-too-complex, got {result:?}"
                ));
            }
        } else {
            let expected = assertion.expectation.unwrap_or(false);
            match result {
                Ok(actual) if actual == expected => {}
                Ok(actual) => failures.push(format!("{label}: expected {expected}, got {actual}")),
                Err(error) => {
                    failures.push(format!("{label}: expected {expected}, got error {error}"));
                }
            }
        }
    }

    for assertion in &stage.list_objects_assertions {
        *assertions += 1;
        let label = format!(
            "{file_name} / {case_name} / stage {stage_index} / list objects {} {} {}",
            assertion.request.user, assertion.request.relation, assertion.request.object_type
        );
        let subject = match Subject::parse(&assertion.request.user) {
            Ok(subject) => subject,
            Err(error) => {
                failures.push(format!("{label}: invalid subject: {error}"));
                continue;
            }
        };
        let result = engine.list_objects_with_tuples(
            &subject,
            &assertion.request.relation,
            &assertion.request.object_type,
            &contextual(&assertion.contextual_tuples),
        );
        if assertion.error_code == Some(2002) {
            if !matches!(&result, Err(error) if is_too_complex(error)) {
                failures.push(format!(
                    "{label}: expected resolution-too-complex, got {result:?}"
                ));
            }
        } else {
            let expected: BTreeSet<String> = assertion
                .expectation
                .as_deref()
                .unwrap_or_default()
                .iter()
                .cloned()
                .collect();
            match result {
                Ok(actual) => {
                    let actual: BTreeSet<String> = actual
                        .into_iter()
                        .map(|id| format!("{}:{id}", assertion.request.object_type))
                        .collect();
                    if actual != expected {
                        failures.push(format!("{label}: expected {expected:?}, got {actual:?}"));
                    }
                }
                Err(error) => {
                    failures.push(format!("{label}: expected {expected:?}, got error {error}"));
                }
            }
        }
    }

    for assertion in &stage.list_users_assertions {
        *assertions += 1;
        let label = format!(
            "{file_name} / {case_name} / stage {stage_index} / list subjects {} {} {:?}",
            assertion.request.object, assertion.request.relation, assertion.request.filters
        );
        let object = match Object::parse(&assertion.request.object) {
            Ok(object) => object,
            Err(error) => {
                failures.push(format!("{label}: invalid object: {error}"));
                continue;
            }
        };
        let result = engine.list_subjects_with_tuples(
            &object,
            &assertion.request.relation,
            &assertion.request.filters,
            &contextual(&assertion.contextual_tuples),
        );
        if assertion.error_code == Some(2002) {
            if !matches!(&result, Err(error) if is_too_complex(error)) {
                failures.push(format!(
                    "{label}: expected resolution-too-complex, got {result:?}"
                ));
            }
        } else {
            let expected: BTreeSet<String> = assertion
                .expectation
                .as_deref()
                .unwrap_or_default()
                .iter()
                .cloned()
                .collect();
            match result {
                Ok(actual) => {
                    let actual: BTreeSet<String> = actual
                        .into_iter()
                        .map(|subject| subject.to_string_form())
                        .collect();
                    if actual != expected {
                        failures.push(format!("{label}: expected {expected:?}, got {actual:?}"));
                    }
                }
                Err(error) => {
                    failures.push(format!("{label}: expected {expected:?}, got error {error}"));
                }
            }
        }
    }

    failures
}

fn contextual(tuples: &[TupleYaml]) -> Vec<RelationshipTuple> {
    tuples.iter().map(RelationshipTuple::from).collect()
}

fn is_too_complex(error: &Error) -> bool {
    matches!(error, Error::ResolutionTooComplex)
}

/// Run the whole suite against a store factory and panic with a summary.
///
/// The factory receives the stage's tuples and returns a store populated with
/// them. Every store adapter therefore runs the exact same checks, lists, and
/// depth assertions.
pub(crate) fn run_suite(
    label: &str,
    factory: impl Fn(&[RelationshipTuple]) -> Result<Arc<dyn TupleStore>, String>,
) {
    let mut failures = Vec::new();
    let mut cases = 0usize;
    let mut assertions = 0usize;

    for fixture in load_fixtures() {
        cases += 1;
        for (stage_index, stage) in fixture.case.stages.iter().enumerate() {
            let tuples = stage.relationship_tuples();
            let store = factory(&tuples).unwrap_or_else(|error| {
                panic!("{label}: failed to build store: {error}");
            });
            let engine = build_engine(stage, store);
            failures.extend(run_stage(
                &fixture.file_name,
                &fixture.case.name,
                stage_index,
                stage,
                &engine,
                &mut assertions,
            ));
        }
    }

    assert!(cases > 0, "{label}: no conformance fixtures found");
    if !failures.is_empty() {
        let shown = failures
            .iter()
            .take(60)
            .cloned()
            .collect::<Vec<_>>()
            .join("\n");
        panic!(
            "{label}: {} of {} assertions failed across {} test cases:\n{shown}",
            failures.len(),
            assertions,
            cases
        );
    }
    eprintln!("{label}: {assertions} assertions across {cases} test cases passed");
}

/// Memory-backed store factory, shared by the memory test and available to
/// other tests that only need a baseline.
pub(crate) fn memory_factory(tuples: &[RelationshipTuple]) -> Result<Arc<dyn TupleStore>, String> {
    MemoryStore::from_wire(tuples.to_vec())
        .map(|store| Arc::new(store) as Arc<dyn TupleStore>)
        .map_err(|error| error.to_string())
}
