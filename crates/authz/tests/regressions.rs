#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::print_stdout,
    clippy::print_stderr,
    reason = "test assertions fail loudly"
)]

use std::{sync::Arc, time::Instant};

#[cfg(feature = "gluesql")]
use authz::TupleStore;
use authz::{
    CompiledModel, Engine, Error, Limits, MemoryStore, Model, Object, RelationshipTuple, Subject,
    TraceEvidence, Tuple,
};

#[test]
fn duplicate_store_and_context_tuples_do_not_cause_exponential_blowup() {
    let model = Model::parse(
        r"
model
  schema 1.1
type user
type folder
  relations
    define parent: [folder]
    define editor: [user]
    define can_write: editor or parent->can_write
type document
  relations
    define folder: [folder]
    define editor: [user]
    define can_write: editor or folder->can_write
",
    )
    .unwrap();

    let depth = 24;
    let mut store = MemoryStore::new();
    let mut context = Vec::new();
    for i in 1..=depth {
        let parent = format!("folder:f{}", i - 1);
        let child = format!("folder:f{i}");
        store.add(&parent, "parent", &child).unwrap();
        context.push(RelationshipTuple::new(&parent, "parent", &child));
        context.push(RelationshipTuple::new(&parent, "parent", &child));
    }
    store
        .add(format!("folder:f{depth}"), "folder", "document:leaf")
        .unwrap();
    context.push(RelationshipTuple::new(
        format!("folder:f{depth}"),
        "folder",
        "document:leaf",
    ));

    let engine = Engine::from_memory(model, store).unwrap();
    let started = Instant::now();
    let allowed = engine
        .check_with_tuples(
            &Subject::new("user", "alice"),
            "can_write",
            &Object::new("document", "leaf"),
            &context,
        )
        .unwrap();
    assert!(!allowed);
    assert!(
        started.elapsed().as_millis() < 500,
        "24-hop check with duplicated store+context tuples took {:?}",
        started.elapsed()
    );
}

#[test]
fn diamond_dag_is_memoized_in_polynomial_time() {
    let model = Model::parse(
        r"
model
  schema 1.1
type user
type folder
  relations
    define parent: [folder]
    define viewer: [user] or viewer from parent
",
    )
    .unwrap();
    let mut store = MemoryStore::new();
    for level in 1..=23 {
        let prev_a = format!("folder:l{}_a", level - 1);
        let prev_b = format!("folder:l{}_b", level - 1);
        let cur_a = format!("folder:l{level}_a");
        let cur_b = format!("folder:l{level}_b");
        store.add(&prev_a, "parent", &cur_a).unwrap();
        store.add(&prev_b, "parent", &cur_a).unwrap();
        store.add(&prev_a, "parent", &cur_b).unwrap();
        store.add(&prev_b, "parent", &cur_b).unwrap();
    }

    let engine = Engine::from_memory(model, store).unwrap();
    let started = Instant::now();
    let allowed = engine
        .check(
            &Subject::new("user", "alice"),
            "viewer",
            &Object::new("folder", "l23_a"),
        )
        .unwrap();
    assert!(!allowed);
    assert!(
        started.elapsed().as_millis() < 500,
        "23-layer diamond DAG check took {:?}",
        started.elapsed()
    );
    let started = Instant::now();
    let subjects = engine
        .list_subjects(
            &Object::new("folder", "l23_a"),
            "viewer",
            &["user".to_string()],
        )
        .unwrap();
    assert!(subjects.is_empty());
    assert!(
        started.elapsed().as_millis() < 500,
        "23-layer diamond DAG list_subjects took {:?}",
        started.elapsed()
    );
}

#[test]
fn cycle_memoization_does_not_poison_sibling_objects() {
    let model = Model::parse(
        r"
model
  schema 1.1
type user
type folder
  relations
    define parent: [folder]
    define viewer: [user] or viewer from parent
",
    )
    .unwrap();
    let mut store = MemoryStore::new();
    store.add("folder:b", "parent", "folder:a").unwrap();
    store.add("folder:c", "parent", "folder:a").unwrap();
    store.add("folder:a", "parent", "folder:b").unwrap();
    store.add("user:alice", "viewer", "folder:c").unwrap();
    let engine = Engine::from_memory(model, store).unwrap();

    let objects = engine
        .list_objects(&Subject::new("user", "alice"), "viewer", "folder")
        .unwrap();
    assert_eq!(objects, vec!["a", "b", "c"]);
}

#[test]
fn depth_sensitive_memoization_preserves_2002_at_boundary() {
    let model = Model::parse(
        r"
model
  schema 1.1
type user
type folder
  relations
    define parent: [folder]
    define viewer: [user] or viewer from parent
",
    )
    .unwrap();
    let mut store = MemoryStore::new();
    store.add("user:alice", "viewer", "folder:f00").unwrap();
    for i in 1..=25 {
        store
            .add(
                format!("folder:f{:02}", i - 1),
                "parent",
                format!("folder:f{i:02}"),
            )
            .unwrap();
    }
    let engine = Engine::from_memory(model, store).unwrap();
    assert!(
        engine
            .check(
                &Subject::new("user", "alice"),
                "viewer",
                &Object::new("folder", "f25"),
            )
            .unwrap()
    );
    assert_eq!(
        engine.list_objects(&Subject::new("user", "alice"), "viewer", "folder"),
        Err(Error::ResolutionTooComplex)
    );
}

#[test]
fn compiled_model_can_be_shared_across_engines() {
    let compiled = Arc::new(
        CompiledModel::parse(
            r"
model
  schema 1.1
type user
type group
  relations
    define member: [user]
type doc
  relations
    define viewer: [group#member]
",
        )
        .unwrap(),
    );

    assert!(compiled.relation_may_yield_type("doc", "viewer", "user"));
    assert!(!compiled.relation_may_yield_type("doc", "viewer", "group"));

    let mut store_a = MemoryStore::new();
    store_a.add("group:eng#member", "viewer", "doc:1").unwrap();
    store_a.add("user:alice", "member", "group:eng").unwrap();

    let mut store_b = MemoryStore::new();
    store_b.add("group:ops#member", "viewer", "doc:1").unwrap();
    store_b.add("user:bob", "member", "group:ops").unwrap();

    let engine_a = Engine::with_compiled(Arc::clone(&compiled), store_a);
    let engine_b = Engine::with_compiled_store(Arc::clone(&compiled), store_b.shared());

    assert!(
        engine_a
            .check(
                &Subject::new("user", "alice"),
                "viewer",
                &Object::new("doc", "1")
            )
            .unwrap()
    );
    assert!(
        !engine_a
            .check(
                &Subject::new("user", "bob"),
                "viewer",
                &Object::new("doc", "1")
            )
            .unwrap()
    );
    assert!(
        engine_b
            .check(
                &Subject::new("user", "bob"),
                "viewer",
                &Object::new("doc", "1")
            )
            .unwrap()
    );
    assert!(
        !engine_b
            .check(
                &Subject::new("user", "alice"),
                "viewer",
                &Object::new("doc", "1")
            )
            .unwrap()
    );
}

#[test]
fn bug1_multihop_userset_list_subjects_and_exclusion() {
    let model = Model::parse(
        r"
model
  schema 1.1
type user
type group
  relations
    define member: [user]
type team
  relations
    define member: [group#member]
type folder
  relations
    define banned: [team#member]
type document
  relations
    define parent: [folder]
    define viewer: [team#member]
    define can_read: [user] but not banned from parent
",
    )
    .unwrap();

    let mut store = MemoryStore::new();
    store.add("user:alice", "member", "group:g1").unwrap();
    store.add("group:g1#member", "member", "team:t1").unwrap();
    store
        .add("team:t1#member", "viewer", "document:d1")
        .unwrap();
    store.add("folder:f1", "parent", "document:d1").unwrap();
    store.add("team:t1#member", "banned", "folder:f1").unwrap();
    store.add("user:alice", "can_read", "document:d1").unwrap();
    store.add("user:bob", "can_read", "document:d1").unwrap();

    let engine = Engine::from_memory(model, store).unwrap();
    let doc = Object::new("document", "d1");
    assert!(
        engine
            .check(&Subject::new("user", "alice"), "viewer", &doc)
            .unwrap()
    );
    assert_eq!(
        engine
            .list_subjects(&doc, "viewer", &["user".to_string()])
            .unwrap(),
        vec![Subject::new("user", "alice")]
    );
    assert!(
        !engine
            .check(&Subject::new("user", "alice"), "can_read", &doc)
            .unwrap()
    );
    assert_eq!(
        engine
            .list_subjects(&doc, "can_read", &["user".to_string()])
            .unwrap(),
        vec![Subject::new("user", "bob")]
    );
}

#[test]
fn bug2_wildcard_through_userset_positive_and_excluded() {
    let model = Model::parse(
        r"
model
  schema 1.1
type user
type group
  relations
    define member: [user, user:*]
type document
  relations
    define viewer: [group#member]
    define blocked: [group#member]
    define can_read: [user:*] but not blocked
",
    )
    .unwrap();

    let mut store = MemoryStore::new();
    store.add("user:*", "member", "group:everyone").unwrap();
    store
        .add("group:everyone#member", "viewer", "document:d1")
        .unwrap();
    store.add("user:*", "can_read", "document:d2").unwrap();
    store
        .add("group:everyone#member", "blocked", "document:d2")
        .unwrap();
    store.add("user:alice", "member", "group:other").unwrap();

    let engine = Engine::from_memory(model, store).unwrap();
    assert_eq!(
        engine
            .list_subjects(
                &Object::new("document", "d1"),
                "viewer",
                &["user".to_string()]
            )
            .unwrap(),
        vec![Subject::new("user", "*")]
    );
    assert!(
        !engine
            .check(
                &Subject::new("user", "alice"),
                "can_read",
                &Object::new("document", "d2")
            )
            .unwrap()
    );
    assert!(
        engine
            .list_subjects(
                &Object::new("document", "d2"),
                "can_read",
                &["user".to_string()]
            )
            .unwrap()
            .is_empty()
    );
}

#[test]
fn bug3_difference_subtract_intersection_with_wildcard_does_not_fail_open() {
    let model = Model::parse(
        r"
model
  schema 1.1
type user
type document
  relations
    define a: [user, user:*]
    define b: [user]
    define c: [user:*]
    define viewer: a but not (b and c)
",
    )
    .unwrap();
    let mut store = MemoryStore::new();
    store.add("user:*", "a", "document:1").unwrap();
    store.add("user:*", "c", "document:1").unwrap();
    store.add("user:alice", "a", "document:1").unwrap();
    store.add("user:alice", "b", "document:1").unwrap();
    store.add("user:erin", "a", "document:1").unwrap();

    let engine = Engine::from_memory(model, store).unwrap();
    let doc = Object::new("document", "1");

    assert!(
        !engine
            .check(&Subject::new("user", "alice"), "viewer", &doc)
            .unwrap()
    );
    assert!(
        engine
            .check(&Subject::new("user", "erin"), "viewer", &doc)
            .unwrap()
    );
    assert!(
        engine
            .check(&Subject::new("user", "bob"), "viewer", &doc)
            .unwrap()
    );
    assert_eq!(
        engine
            .list_subjects(&doc, "viewer", &["user".to_string()])
            .unwrap(),
        vec![Subject::new("user", "*"), Subject::new("user", "erin")]
    );
}

#[test]
fn bug4_contextual_tuples_enforce_direct_types() {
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
    define viewer: [user]
    define can_read: viewer
",
    )
    .unwrap();
    let engine = Engine::from_memory(model, MemoryStore::new()).unwrap();
    let doc = Object::new("document", "1");
    let err = engine
        .check_with_tuples(
            &Subject::new("user", "alice"),
            "viewer",
            &doc,
            &[RelationshipTuple::new("user:*", "viewer", "document:1")],
        )
        .unwrap_err();
    assert!(matches!(err, Error::InvalidInput(_)));
    let err = engine
        .check_with_tuples(
            &Subject::new("user", "alice"),
            "viewer",
            &doc,
            &[RelationshipTuple::new(
                "group:eng#member",
                "viewer",
                "document:1",
            )],
        )
        .unwrap_err();
    assert!(matches!(err, Error::InvalidInput(_)));
    let err = engine
        .check_with_tuples(
            &Subject::new("user", "alice"),
            "can_read",
            &doc,
            &[RelationshipTuple::new(
                "user:alice",
                "can_read",
                "document:1",
            )],
        )
        .unwrap_err();
    assert!(matches!(err, Error::InvalidInput(_)));
    assert!(
        engine
            .check_with_tuples(
                &Subject::new("user", "alice"),
                "can_read",
                &doc,
                &[RelationshipTuple::new("user:alice", "viewer", "document:1")],
            )
            .unwrap()
    );
}

#[test]
fn bug5_userset_implies_respects_difference_exclusions() {
    let model = Model::parse(
        r"
model
  schema 1.1
type user
type document
  relations
    define editor: [user]
    define blocked: [user, document#editor]
    define can_read: editor but not blocked
",
    )
    .unwrap();
    let mut store = MemoryStore::new();
    store
        .add("document:1#editor", "blocked", "document:1")
        .unwrap();

    let engine = Engine::from_memory(model, store).unwrap();
    assert!(
        !engine
            .check(
                &Subject::userset("document", "1", "editor"),
                "can_read",
                &Object::new("document", "1"),
            )
            .unwrap()
    );
    assert!(
        engine
            .check(
                &Subject::userset("document", "2", "editor"),
                "can_read",
                &Object::new("document", "2"),
            )
            .unwrap()
    );
    assert!(
        engine
            .check(
                &Subject::userset("document", "1", "editor"),
                "editor",
                &Object::new("document", "1"),
            )
            .unwrap()
    );
}

#[test]
fn bug6_pagination_wildcard_first_special_ids_colons_multifilter_and_zero_limit() {
    let model = Model::parse(
        r"
model
  schema 1.1
type user
type service
type group
  relations
    define member: [user]
    define admin: [user]
type document
  relations
    define viewer: [user, user:*, service, group#member, group#admin]
",
    )
    .unwrap();
    let mut store = MemoryStore::new();
    store.add("user:*", "viewer", "document:1").unwrap();
    store.add("user:!admin", "viewer", "document:1").unwrap();
    store.add("user:auth0:123", "viewer", "document:1").unwrap();
    store.add("user:auth0:456", "viewer", "document:1").unwrap();
    store.add("service:ci", "viewer", "document:1").unwrap();
    store
        .add("group:eng#member", "viewer", "document:1")
        .unwrap();
    store
        .add("group:eng#admin", "viewer", "document:1")
        .unwrap();

    let engine = Engine::from_memory(model, store).unwrap();
    let doc = Object::new("document", "1");
    let api = engine.sql();
    let filters = vec!["user".to_string(), "service".to_string()];
    let mut collected = Vec::new();
    let mut cursor: Option<String> = None;
    for _ in 0..20 {
        let rows = engine
            .list_subjects_page(&doc, "viewer", &filters, Some(1), cursor.as_deref())
            .unwrap();
        assert_eq!(rows.len(), 1);
        collected.push(rows[0].subject_id.clone());
        cursor = rows[0].next_cursor.clone();
        if cursor.is_none() {
            break;
        }
    }
    assert_eq!(
        collected,
        vec![
            "user:*",
            "service:ci",
            "user:!admin",
            "user:auth0:123",
            "user:auth0:456"
        ]
    );
    let mut sql_users = Vec::new();
    let mut cursor: Option<String> = None;
    for _ in 0..20 {
        let rows = api
            .list_accessible_subjects(
                "document",
                "1",
                "viewer",
                "user",
                Some(1),
                cursor.as_deref(),
            )
            .unwrap();
        assert_eq!(rows.len(), 1);
        sql_users.push(rows[0].subject_id.clone());
        cursor = rows[0].next_cursor.clone();
        if cursor.is_none() {
            break;
        }
    }
    assert_eq!(sql_users, vec!["*", "!admin", "auth0:123", "auth0:456"]);
    let multi_filters = vec!["group#member".to_string(), "group#admin".to_string()];
    let mut multi_rows = Vec::new();
    let mut cursor: Option<String> = None;
    for _ in 0..20 {
        let rows = api
            .list_accessible_subjects_with_tuples(
                "document",
                "1",
                "viewer",
                &multi_filters,
                Some(1),
                cursor.as_deref(),
                &[],
            )
            .unwrap();
        assert_eq!(rows.len(), 1);
        multi_rows.push(rows[0].subject_id.clone());
        cursor = rows[0].next_cursor.clone();
        if cursor.is_none() {
            break;
        }
    }
    assert_eq!(multi_rows, vec!["group:eng#admin", "group:eng#member"]);
    assert!(
        engine
            .list_objects_page(
                &Subject::new("user", "auth0:123"),
                "viewer",
                "document",
                Some(0),
                None,
            )
            .unwrap()
            .is_empty()
    );
    assert!(
        engine
            .list_subjects_page(&doc, "viewer", &["user".to_string()], Some(0), None)
            .unwrap()
            .is_empty()
    );
    assert!(
        api.list_accessible_objects("user", "auth0:123", "viewer", "document", Some(0), None)
            .unwrap()
            .is_empty()
    );
    assert!(
        api.list_accessible_objects("user", "auth0:123", "viewer", "document", Some(-5), None)
            .unwrap()
            .is_empty()
    );
    assert!(
        api.list_accessible_subjects("document", "1", "viewer", "user", Some(0), None)
            .unwrap()
            .is_empty()
    );
    assert!(
        api.list_accessible_subjects("document", "1", "viewer", "user", Some(-1), None)
            .unwrap()
            .is_empty()
    );
}

#[test]
fn bug7_recursive_ttu_cycle_inside_difference_subtract_terminates() {
    let model = Model::parse(
        r"
model
  schema 1.1
type user
type folder
  relations
    define parent: [folder]
    define other: [user]
    define direct_sub: [user] but not direct_sub from parent
    define nested_sub: [user] but not (other or nested_sub from parent)
",
    )
    .unwrap();
    let mut store = MemoryStore::new();
    store.add("folder:a", "parent", "folder:b").unwrap();
    store.add("folder:b", "parent", "folder:a").unwrap();
    store.add("user:alice", "direct_sub", "folder:a").unwrap();
    store.add("user:alice", "direct_sub", "folder:b").unwrap();
    store.add("user:alice", "nested_sub", "folder:a").unwrap();
    store.add("user:alice", "nested_sub", "folder:b").unwrap();

    let engine = Engine::from_memory(model, store).unwrap();
    assert!(
        engine
            .check(
                &Subject::new("user", "alice"),
                "direct_sub",
                &Object::new("folder", "a"),
            )
            .is_ok()
    );
    assert!(
        engine
            .check(
                &Subject::new("user", "alice"),
                "nested_sub",
                &Object::new("folder", "a"),
            )
            .is_ok()
    );
}

#[test]
fn bug8_direct_match_checked_before_deep_userset_tuple() {
    let model = Model::parse(
        r"
model
  schema 1.1
type user
type group
  relations
    define member: [user, group#member]
type document
  relations
    define viewer: [user, user:*, group#member]
",
    )
    .unwrap();
    let mut store = MemoryStore::new();
    for i in 0..30 {
        store
            .add(
                format!("group:g{i}#member"),
                "member",
                format!("group:g{}", i + 1),
            )
            .unwrap();
    }
    store
        .add("group:g30#member", "viewer", "document:d1")
        .unwrap();
    store.add("user:alice", "viewer", "document:d1").unwrap();
    store
        .add("group:g30#member", "viewer", "document:d2")
        .unwrap();
    store.add("user:*", "viewer", "document:d2").unwrap();

    let engine = Engine::from_memory(model, store).unwrap();

    assert!(
        engine
            .check(
                &Subject::new("user", "alice"),
                "viewer",
                &Object::new("document", "d1"),
            )
            .unwrap()
    );
    assert!(
        engine
            .check(
                &Subject::new("user", "bob"),
                "viewer",
                &Object::new("document", "d2"),
            )
            .unwrap()
    );
}

#[test]
fn bug9_model_validation_rejects_nested_empty_multi_this_and_non_direct_tupleset() {
    let nested_empty_inter = r#"{
        "schema_version": "1.1",
        "types": [
            {"name": "user", "relations": []},
            {"name": "doc", "relations": [
                {"name": "a", "rewrite": {"kind": "this"}, "direct_types": [{"type": "user"}]},
                {"name": "r", "rewrite": {"kind": "union", "children": [
                    {"kind": "computed", "relation": "a"},
                    {"kind": "intersection", "children": []}
                ]}, "direct_types": []}
            ]}
        ]
    }"#;
    assert!(matches!(
        Model::from_json(nested_empty_inter),
        Err(Error::InvalidModel(_))
    ));
    let nested_empty_union = r#"{
        "schema_version": "1.1",
        "types": [
            {"name": "user", "relations": []},
            {"name": "doc", "relations": [
                {"name": "a", "rewrite": {"kind": "this"}, "direct_types": [{"type": "user"}]},
                {"name": "r", "rewrite": {"kind": "difference",
                    "base": {"kind": "computed", "relation": "a"},
                    "subtract": {"kind": "union", "children": []}
                }, "direct_types": []}
            ]}
        ]
    }"#;
    assert!(matches!(
        Model::from_json(nested_empty_union),
        Err(Error::InvalidModel(_))
    ));
    let this_in_subtract_no_types = r#"{
        "schema_version": "1.1",
        "types": [
            {"name": "user", "relations": []},
            {"name": "doc", "relations": [
                {"name": "a", "rewrite": {"kind": "this"}, "direct_types": [{"type": "user"}]},
                {"name": "r", "rewrite": {"kind": "difference",
                    "base": {"kind": "computed", "relation": "a"},
                    "subtract": {"kind": "this"}
                }, "direct_types": []}
            ]}
        ]
    }"#;
    assert!(matches!(
        Model::from_json(this_in_subtract_no_types),
        Err(Error::InvalidModel(_))
    ));
    let multi_this = r"
model
  schema 1.1
type user
type group
type doc
  relations
    define viewer: [user] but not [group]
";
    assert!(matches!(
        Model::parse(multi_this),
        Err(Error::InvalidModel(_))
    ));
    let non_direct_tupleset = r"
model
  schema 1.1
type user
type folder
  relations
    define viewer: [user]
type doc
  relations
    define detached: [folder]
    define parent: [folder] but not detached
    define viewer: viewer from parent
";
    assert!(matches!(
        Model::parse(non_direct_tupleset),
        Err(Error::InvalidModel(_))
    ));
}

#[test]
fn bug10_explain_trace_fixes() {
    let model = Model::parse(
        r"
model
  schema 1.1
type user
type service
type group
  relations
    define member: [user]
type folder
  relations
    define parent: [folder]
    define viewer: [user, user:*, service:*, group#member] or viewer from parent
type document
  relations
    define a: [user]
    define b: [user]
    define blocked: [user]
    define leaf: [user, user:*, service:*, group#member]
    define nested_inter: (a and b) or blocked
    define guarded: a but not blocked
",
    )
    .unwrap();
    let mut store = MemoryStore::new();
    store.add("user:alice", "a", "document:1").unwrap();
    store.add("user:bob", "a", "document:1").unwrap();
    store.add("user:bob", "blocked", "document:1").unwrap();
    store.add("service:*", "leaf", "document:2").unwrap();
    store.add("user:*", "leaf", "document:3").unwrap();
    store.add("group:eng#member", "leaf", "document:4").unwrap();
    store.add("user:carol", "member", "group:eng").unwrap();
    store.add("folder:f1", "parent", "folder:f2").unwrap();
    store.add("folder:f2", "parent", "folder:f1").unwrap();

    let engine = Engine::from_memory(model, store).unwrap();
    let trace = engine
        .explain(
            &Subject::new("user", "alice"),
            "nested_inter",
            &Object::new("document", "1"),
            None,
        )
        .unwrap();
    assert!(!trace.result);
    assert!(!trace.root.result);
    assert_eq!(trace.root.children[0].node_type, "intersection");
    assert!(!trace.root.children[0].result);
    let cycle_trace = engine
        .explain(
            &Subject::new("user", "alice"),
            "viewer",
            &Object::new("folder", "f1"),
            None,
        )
        .unwrap();
    assert!(!cycle_trace.result);
    let wrong_wc = engine
        .explain(
            &Subject::new("user", "alice"),
            "leaf",
            &Object::new("document", "2"),
            None,
        )
        .unwrap();
    assert!(!wrong_wc.result);
    assert!(wrong_wc.root.evidence.is_empty());
    let good_wc = engine
        .explain(
            &Subject::new("user", "alice"),
            "leaf",
            &Object::new("document", "3"),
            Some(1),
        )
        .unwrap();
    assert!(good_wc.result);
    assert!(good_wc.root.result);
    assert!(
        !good_wc.truncated,
        "leaf node with max_nodes=1 must not report truncated"
    );
    assert_eq!(
        good_wc.root.evidence,
        vec![TraceEvidence {
            subject_type: "user".to_string(),
            subject_id: "*".to_string(),
            relation: "leaf".to_string(),
            object_type: "document".to_string(),
            object_id: "3".to_string(),
        }]
    );
    let us_trace = engine
        .explain(
            &Subject::new("user", "carol"),
            "leaf",
            &Object::new("document", "4"),
            None,
        )
        .unwrap();
    assert!(us_trace.result);
    assert!(!us_trace.root.children.is_empty());
    assert!(!us_trace.root.evidence.is_empty());
    let tight_diff = engine
        .explain(
            &Subject::new("user", "bob"),
            "guarded",
            &Object::new("document", "1"),
            Some(2),
        )
        .unwrap();
    assert!(!tight_diff.result);
    assert!(!tight_diff.root.result);
    assert!(tight_diff.truncated);
    assert!(tight_diff.node_count <= 2);
}

#[test]
fn bug13_parser_rejects_hash_in_object_duplicate_hash_wildcard_userset_and_empty_relation() {
    assert!(Object::parse("document:1#viewer").is_err());
    assert!(Object::parse("doc#1:id").is_err());
    assert!(Subject::parse("group:eng#member#extra").is_err());
    assert!(Subject::parse("user:*#member").is_err());
    let constructed = Subject::userset("user", "*", "member");
    assert!(!constructed.is_wildcard());
    assert!(Subject::new("user", "*").is_wildcard());
    assert!(Tuple::from_wire(&RelationshipTuple::new("user:alice", "", "document:1")).is_err());
    let mut store = MemoryStore::new();
    assert!(store.add("user:alice", "", "document:1").is_err());
}

#[cfg(feature = "gluesql")]
#[test]
fn bug11_gluesql_deduplicates_and_validates_before_deleting() {
    let store = authz::GlueStore::new().unwrap();
    let t = RelationshipTuple::new("user:alice", "viewer", "document:1");
    store.insert(&t).unwrap();
    store.insert(&t).unwrap();
    assert_eq!(store.tuples_for_object("document", "1", "viewer").len(), 1);
    let err = store
        .replace_tuples([
            RelationshipTuple::new("user:bob", "viewer", "document:1"),
            RelationshipTuple::new("user:*#member", "viewer", "document:1"),
        ])
        .unwrap_err();
    assert!(matches!(err, Error::InvalidInput(_)));
    let remaining = store.tuples_for_object("document", "1", "viewer");
    assert_eq!(remaining.len(), 1);
    assert_eq!(remaining[0].subject, Subject::new("user", "alice"));
    store.replace_tuples([t.clone(), t]).unwrap();
    assert_eq!(store.tuples_for_object("document", "1", "viewer").len(), 1);
}

#[test]
fn custom_limits_still_work_through_engine() {
    let model = Model::parse(
        r"
model
  schema 1.1
type user
type folder
  relations
    define parent: [folder]
    define viewer: [user] or viewer from parent
",
    )
    .unwrap();
    let mut store = MemoryStore::new();
    store.add("user:alice", "viewer", "folder:0").unwrap();
    store.add("folder:0", "parent", "folder:1").unwrap();
    store.add("folder:1", "parent", "folder:2").unwrap();
    let engine = Engine::from_memory(model, store).unwrap();

    assert!(
        engine
            .check_with_limits(
                &Subject::new("user", "alice"),
                "viewer",
                &Object::new("folder", "2"),
                Limits {
                    check_depth: 3,
                    inline_depth: 2,
                },
            )
            .unwrap()
    );
    assert_eq!(
        engine.check_with_limits(
            &Subject::new("user", "alice"),
            "viewer",
            &Object::new("folder", "2"),
            Limits {
                check_depth: 2,
                inline_depth: 1,
            },
        ),
        Err(Error::ResolutionTooComplex)
    );
}

#[test]
fn intersection_short_circuit_does_not_leak_excluded_into_outer_wildcard_difference() {
    let model = Model::parse(
        r"
model
  schema 1.1
type user
type document
  relations
    define everyone: [user:*]
    define member: [user]
    define banned: [user]
    define active: [user]
    define sub_left: (member but not banned) and active
    define sub_right: active and (member but not banned)
    define viewer_left: everyone but not sub_left
    define viewer_right: everyone but not sub_right
",
    )
    .unwrap();
    let mut store = MemoryStore::new();
    store.add("user:*", "everyone", "document:1").unwrap();
    store.add("user:alice", "member", "document:1").unwrap();
    store.add("user:alice", "banned", "document:1").unwrap();

    let engine = Engine::from_memory(model, store).unwrap();
    let doc = Object::new("document", "1");
    let filters = vec!["user".to_string()];

    let left = engine.list_subjects(&doc, "viewer_left", &filters).unwrap();
    let right = engine
        .list_subjects(&doc, "viewer_right", &filters)
        .unwrap();
    assert_eq!(left, vec![Subject::new("user", "*")]);
    assert_eq!(right, vec![Subject::new("user", "*")]);
}

#[test]
fn empty_sql_subject_cursor_and_bare_wildcard_engine_cursor() {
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
    define viewer: [user, user:*, group#member]
",
    )
    .unwrap();
    let mut store = MemoryStore::new();
    store.add("user:*", "viewer", "document:1").unwrap();
    store.add("user:!admin", "viewer", "document:1").unwrap();
    store.add("user:alice", "viewer", "document:1").unwrap();
    store
        .add("group:!eng#member", "viewer", "document:1")
        .unwrap();
    store
        .add("group:ops#member", "viewer", "document:1")
        .unwrap();

    let engine = Engine::from_memory(model, store).unwrap();
    let doc = Object::new("document", "1");
    let api = engine.sql();
    let sql_users: Vec<String> = api
        .list_accessible_subjects("document", "1", "viewer", "user", None, Some(""))
        .unwrap()
        .into_iter()
        .map(|row| row.subject_id)
        .collect();
    assert_eq!(sql_users, vec!["*", "!admin", "alice"]);

    let sql_groups: Vec<String> = api
        .list_accessible_subjects("document", "1", "viewer", "group#member", None, Some(""))
        .unwrap()
        .into_iter()
        .map(|row| row.subject_id)
        .collect();
    assert_eq!(sql_groups, vec!["!eng", "ops"]);

    let sql_single_with_tuples: Vec<String> = api
        .list_accessible_subjects_with_tuples(
            "document",
            "1",
            "viewer",
            &["user".to_string()],
            None,
            Some(""),
            &[],
        )
        .unwrap()
        .into_iter()
        .map(|row| row.subject_id)
        .collect();
    assert_eq!(sql_single_with_tuples, vec!["*", "!admin", "alice"]);
    let after_wc: Vec<String> = engine
        .list_subjects_page(&doc, "viewer", &["user".to_string()], None, Some("*"))
        .unwrap()
        .into_iter()
        .map(|row| row.subject_id)
        .collect();
    assert_eq!(after_wc, vec!["user:!admin", "user:alice"]);
}

#[test]
fn explain_direct_userset_match_does_not_duplicate_evidence_or_consume_child_budget() {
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
    define viewer: [group#member]
",
    )
    .unwrap();
    let mut store = MemoryStore::new();
    store
        .add("group:eng#member", "viewer", "document:1")
        .unwrap();

    let engine = Engine::from_memory(model, store).unwrap();
    let subject = Subject::userset("group", "eng", "member");
    let doc = Object::new("document", "1");

    let trace = engine.explain(&subject, "viewer", &doc, Some(1)).unwrap();
    assert!(trace.result);
    assert!(trace.root.result);
    assert!(!trace.truncated);
    assert_eq!(trace.node_count, 1);
    assert!(trace.root.children.is_empty());
    assert_eq!(
        trace.root.evidence,
        vec![TraceEvidence {
            subject_type: "group".to_string(),
            subject_id: "eng".to_string(),
            relation: "viewer".to_string(),
            object_type: "document".to_string(),
            object_id: "1".to_string(),
        }]
    );
    let full = engine.explain(&subject, "viewer", &doc, None).unwrap();
    assert!(full.result);
    assert!(!full.truncated);
    assert_eq!(full.node_count, 1);
    assert!(full.root.children.is_empty());
    assert_eq!(full.root.evidence.len(), 1);
}
