//! Direct tests for the subject/relation/resource contract.
//!
//! These cover cases that are easy to lose when an engine assumes the subject
//! is a user: other object types as subjects, usersets on any type, wildcards,
//! and model JSON round-trips.
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::print_stdout,
    clippy::print_stderr,
    reason = "test support code reports and fails loudly"
)]

use authz::{Engine, Error, MemoryStore, Model, Object, RelationshipTuple, Subject};

fn model() -> Model {
    Model::parse(
        r"
model
  schema 1.1

type user

type team
  relations
    define member: [user, team#member]

type service
  relations
    define team: [team]
    define deployer: [team#member]

type repository
  relations
    define owner: [user]
    define reader: [user, service, team#member]
    define writer: [user, service, team#member]
    define can_read: reader or writer
    define can_write: writer
    define blocked: [user, service, team#member]
    define visible: can_read but not blocked
",
    )
    .unwrap()
}

fn engine() -> Engine {
    let mut store = MemoryStore::new();
    // A service, not a user, is the subject of this grant.
    store
        .add("service:ci", "reader", "repository:my-repo")
        .unwrap();
    // A userset subject.
    store
        .add("team:platform#member", "writer", "repository:my-repo")
        .unwrap();
    store.add("user:alice", "member", "team:platform").unwrap();
    // An actual user.
    store
        .add("user:bob", "reader", "repository:my-repo")
        .unwrap();
    store
        .add("user:mallory", "blocked", "repository:my-repo")
        .unwrap();
    Engine::from_memory(model(), store).unwrap()
}

#[test]
fn subjects_are_any_typed_object() {
    let engine = engine();
    let repo = Object::new("repository", "my-repo");

    assert!(
        engine
            .check(&Subject::new("service", "ci"), "can_read", &repo)
            .unwrap()
    );
    assert!(
        !engine
            .check(&Subject::new("service", "ci"), "can_write", &repo)
            .unwrap()
    );

    // A userset subject on its own.
    assert!(
        engine
            .check(
                &Subject::userset("team", "platform", "member"),
                "can_write",
                &repo,
            )
            .unwrap()
    );

    // A concrete member inherits through the userset.
    assert!(
        engine
            .check(&Subject::new("user", "alice"), "can_write", &repo)
            .unwrap()
    );
    assert!(
        !engine
            .check(&Subject::new("user", "bob"), "can_write", &repo)
            .unwrap()
    );
}

#[test]
fn usersets_satisfy_their_own_relation_on_the_same_object() {
    let engine = engine();
    let repo = Object::new("repository", "my-repo");
    assert!(
        engine
            .check(
                &Subject::userset("team", "platform", "member"),
                "writer",
                &repo,
            )
            .unwrap()
    );
}

#[test]
fn a_wildcard_does_not_grant_a_userset_subject() {
    let model = Model::parse(
        r"
model
  schema 1.1
type user
type group
  relations
    define member: [user]
type document
  relations
    define open: [group:*]
    define viewer: [group#member]
",
    )
    .unwrap();
    let mut store = MemoryStore::new();
    store.add("group:*", "open", "document:d").unwrap();
    store
        .add("group:eng#member", "viewer", "document:d")
        .unwrap();
    let engine = Engine::from_memory(model, store).unwrap();

    let userset = Subject::userset("group", "eng", "member");
    assert!(
        !engine
            .check(&userset, "open", &Object::new("document", "d"))
            .unwrap()
    );
    assert!(
        engine
            .check(&userset, "viewer", &Object::new("document", "d"))
            .unwrap()
    );
}

#[test]
fn contextual_tuples_are_request_scoped() {
    let engine = engine();
    let repo = Object::new("repository", "my-repo");
    let contextual = [RelationshipTuple::new(
        "user:carol",
        "reader",
        "repository:my-repo",
    )];

    assert!(
        !engine
            .check(&Subject::new("user", "carol"), "can_read", &repo)
            .unwrap()
    );
    assert!(
        engine
            .check_with_tuples(
                &Subject::new("user", "carol"),
                "can_read",
                &repo,
                &contextual,
            )
            .unwrap()
    );
}

#[test]
fn lists_keep_subject_types_separate() {
    let engine = engine();
    let repo = Object::new("repository", "my-repo");

    let concrete = engine
        .list_subjects(&repo, "can_read", &["user".to_string()])
        .unwrap();
    let concrete: Vec<String> = concrete.into_iter().map(|s| s.to_string_form()).collect();
    assert_eq!(
        concrete,
        vec!["user:alice".to_string(), "user:bob".to_string()]
    );

    let services = engine
        .list_subjects(&repo, "can_read", &["service".to_string()])
        .unwrap();
    assert_eq!(
        services
            .into_iter()
            .map(|s| s.to_string_form())
            .collect::<Vec<_>>(),
        vec!["service:ci".to_string()]
    );

    let usersets = engine
        .list_subjects(&repo, "can_write", &["team#member".to_string()])
        .unwrap();
    assert_eq!(
        usersets
            .into_iter()
            .map(|s| s.to_string_form())
            .collect::<Vec<_>>(),
        vec!["team:platform#member".to_string()]
    );
}

#[test]
fn model_json_round_trips() {
    let model = model();
    let json = model.to_json_string();
    let restored = Model::from_json(&json).unwrap();
    assert_eq!(model, restored);

    let value = model.to_json();
    let restored = Model::from_json_value(value).unwrap();
    assert_eq!(model, restored);
}

#[test]
fn invalid_models_are_rejected() {
    let error = Model::parse(
        r"
model
  schema 1.1
type user
type document
  relations
    define viewer: [group#member]
",
    )
    .unwrap_err();
    assert!(matches!(error, Error::InvalidModel(_)));
    assert!(error.to_string().contains("undefined type"));
}

#[test]
fn depth_limit_returns_code_2002() {
    // Requirement: a check resolves 25 parent or userset hops and raises at 26.
    // Lists use a one-step-smaller budget and raise instead of returning a
    // partial list. Exclusions and computed relations do not add steps of
    // their own, matching the model's resolution semantics.
    let model = Model::parse(
        r"
model
  schema 1.1
type user
type group
  relations
    define member: [user, group#member]
",
    )
    .unwrap();
    let mut store = MemoryStore::new();
    store.add("user:alice", "member", "group:g0").unwrap();
    for index in 0..30 {
        let subject = format!("group:g{index}#member");
        let object = format!("group:g{}", index + 1);
        store.add(&subject, "member", &object).unwrap();
    }
    let engine = Engine::from_memory(model, store).unwrap();
    let error = engine
        .check(
            &Subject::new("user", "alice"),
            "member",
            &Object::new("group", "g30"),
        )
        .unwrap_err();
    assert_eq!(error.code(), Some(2002));
}

// Stored tuples are not validated against the model's direct types. A userset
// cycle on a relation that declares no userset is one the model analysis does
// not expect, so no resolution step is recorded for it; the check has to end
// in an error instead of exhausting the stack.
#[test]
fn a_userset_cycle_outside_the_model_ends_in_an_error() {
    let model = Model::parse(
        r"
model
  schema 1.1

type user

type group
  relations
    define member: [user]
",
    )
    .unwrap();
    let mut store = MemoryStore::new();
    store.add("group:a#member", "member", "group:b").unwrap();
    store.add("group:b#member", "member", "group:a").unwrap();
    let engine = Engine::from_memory(model, store).unwrap();

    assert_eq!(
        engine.check(
            &Subject::parse("user:alice").unwrap(),
            "member",
            &Object::parse("group:a").unwrap(),
        ),
        Err(Error::ResolutionTooComplex)
    );
}
