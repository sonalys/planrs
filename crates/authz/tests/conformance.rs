//! Conformance suite against the in-memory store and the gluesql store, plus
//! a bidirectional `list_objects` / `list_subjects` ↔ `check` parity sweep
//! across all fixtures.
//!
//! The same fixtures and assertions are also run against PostgreSQL in
//! `conformance_postgres.rs`.
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::print_stdout,
    clippy::print_stderr,
    reason = "test support code reports and fails loudly"
)]

mod common;

use std::collections::BTreeSet;
#[cfg(feature = "gluesql")]
use std::sync::Arc;

use authz::{Engine, Error, Limits, Object, RelationshipTuple, Subject};
#[cfg(feature = "gluesql")]
use authz::{GlueStore, TupleStore};

#[test]
fn conformance_memory() {
    common::run_suite("memory", common::memory_factory);
}

#[cfg(feature = "gluesql")]
#[test]
fn conformance_gluesql() {
    common::run_suite("gluesql", |tuples| {
        let store = GlueStore::new().map_err(|error| error.to_string())?;
        store
            .replace_tuples(tuples.to_vec())
            .map_err(|error| error.to_string())?;
        Ok(Arc::new(store) as Arc<dyn TupleStore>)
    });
}

#[cfg(not(feature = "gluesql"))]
#[test]
fn conformance_gluesql_is_skipped_without_the_feature() {
    eprintln!("gluesql conformance skipped: enable the `gluesql` feature");
}

fn collect_all_object_pages(
    engine: &Engine,
    subject: &Subject,
    relation: &str,
    object_type: &str,
    page_size: usize,
    ctx: &[RelationshipTuple],
) -> Result<Vec<String>, Error> {
    let mut all = Vec::new();
    let mut cursor: Option<String> = None;
    for _ in 0..10_000 {
        let rows = engine.list_objects_page_with_tuples(
            subject,
            relation,
            object_type,
            Some(page_size),
            cursor.as_deref(),
            ctx,
        )?;
        if rows.is_empty() {
            break;
        }
        assert!(rows.len() <= page_size);
        let next = rows.last().and_then(|row| row.next_cursor.clone());
        for row in &rows {
            assert_eq!(row.next_cursor, next);
            all.push(row.object_id.clone());
        }
        match next {
            Some(next_cursor) => cursor = Some(next_cursor),
            None => break,
        }
    }
    Ok(all)
}

fn collect_all_subject_pages(
    engine: &Engine,
    object: &Object,
    relation: &str,
    filters: &[String],
    page_size: usize,
    ctx: &[RelationshipTuple],
) -> Result<Vec<String>, Error> {
    let mut all = Vec::new();
    let mut cursor: Option<String> = None;
    for _ in 0..10_000 {
        let rows = engine.list_subjects_page_with_tuples(
            object,
            relation,
            filters,
            Some(page_size),
            cursor.as_deref(),
            ctx,
        )?;
        if rows.is_empty() {
            break;
        }
        assert!(rows.len() <= page_size);
        let next = rows.last().and_then(|row| row.next_cursor.clone());
        for row in &rows {
            assert_eq!(row.next_cursor, next);
            all.push(row.subject_id.clone());
        }
        match next {
            Some(next_cursor) => cursor = Some(next_cursor),
            None => break,
        }
    }
    Ok(all)
}

fn stage_concrete_subjects_of_type(
    tuples: &[RelationshipTuple],
    ctx: &[RelationshipTuple],
    type_name: &str,
) -> BTreeSet<Subject> {
    let mut out = BTreeSet::new();
    for raw in tuples.iter().chain(ctx.iter()) {
        if let Ok(subject) = Subject::parse(&raw.user)
            && subject.type_name() == type_name
            && !subject.is_wildcard()
            && !subject.is_userset()
        {
            out.insert(subject);
        }
    }
    out
}

fn stage_object_ids_of_type(
    tuples: &[RelationshipTuple],
    ctx: &[RelationshipTuple],
    type_name: &str,
) -> BTreeSet<String> {
    let mut out = BTreeSet::new();
    for raw in tuples.iter().chain(ctx.iter()) {
        if let Ok(object) = Object::parse(&raw.object)
            && object.type_name == type_name
        {
            out.insert(object.id);
        }
    }
    out
}

/// Melange v0.9.2-style bidirectional `list_objects` / `list_subjects` ↔ `check`
/// parity sweep across every conformance fixture, plus page-size 1 & 2 cursor
/// pagination verification.
#[test]
fn conformance_bidirectional_list_check_parity() {
    let mut failures = Vec::new();
    let mut list_object_checks = 0usize;
    let mut list_subject_checks = 0usize;
    let mut check_cross_checks = 0usize;

    for fixture in common::load_fixtures() {
        for (stage_index, stage) in fixture.case.stages.iter().enumerate() {
            let tuples = stage.relationship_tuples();
            let store = common::memory_factory(&tuples).unwrap();
            let engine = common::build_engine(stage, store);

            // 1. listObjects ↔ check + pagination (page sizes 1 and 2)
            for assertion in &stage.list_objects_assertions {
                if assertion.error_code.is_some() {
                    continue;
                }
                let ctx: Vec<RelationshipTuple> = assertion
                    .contextual_tuples
                    .iter()
                    .map(RelationshipTuple::from)
                    .collect();
                let subject = Subject::parse(&assertion.request.user).unwrap();
                let listed = engine
                    .list_objects_with_tuples(
                        &subject,
                        &assertion.request.relation,
                        &assertion.request.object_type,
                        &ctx,
                    )
                    .unwrap();
                list_object_checks += 1;

                // Strictly sorted & deduplicated
                if !listed.windows(2).all(|w| w[0] < w[1]) {
                    failures.push(format!(
                        "{} / {} / stage {}: list_objects not strictly sorted: {:?}",
                        fixture.file_name, fixture.case.name, stage_index, listed
                    ));
                }

                // Paging with limit=1 and limit=2 reproduces exact list
                for page_size in [1, 2] {
                    let paged = collect_all_object_pages(
                        &engine,
                        &subject,
                        &assertion.request.relation,
                        &assertion.request.object_type,
                        page_size,
                        &ctx,
                    )
                    .unwrap();
                    if paged != listed {
                        failures.push(format!(
                            "{} / {} / stage {}: list_objects page({page_size}) mismatch: got {:?}, expected {:?}",
                            fixture.file_name, fixture.case.name, stage_index, paged, listed
                        ));
                    }
                }

                let listed_set: BTreeSet<&str> = listed.iter().map(String::as_str).collect();
                // Soundness: every listed object passes check
                for id in &listed {
                    let object = Object::new(&assertion.request.object_type, id);
                    let allowed = engine
                        .check_with_tuples(&subject, &assertion.request.relation, &object, &ctx)
                        .unwrap();
                    if !allowed {
                        failures.push(format!(
                            "{} / {} / stage {}: list_objects returned {}:{} but check denied",
                            fixture.file_name,
                            fixture.case.name,
                            stage_index,
                            assertion.request.object_type,
                            id
                        ));
                    }
                }
                // Completeness: every non-listed known object is denied
                let known_ids =
                    stage_object_ids_of_type(&tuples, &ctx, &assertion.request.object_type);
                for id in known_ids {
                    if listed_set.contains(id.as_str()) {
                        continue;
                    }
                    let object = Object::new(&assertion.request.object_type, &id);
                    let allowed = engine
                        .check_with_tuples_and_limits(
                            &subject,
                            &assertion.request.relation,
                            &object,
                            &ctx,
                            Limits::LIST,
                        )
                        .unwrap();
                    if allowed {
                        failures.push(format!(
                            "{} / {} / stage {}: check allowed {}:{} but list_objects omitted it",
                            fixture.file_name,
                            fixture.case.name,
                            stage_index,
                            assertion.request.object_type,
                            id
                        ));
                    }
                }
            }

            // 2. listUsers ↔ check + pagination (page sizes 1 and 2)
            for assertion in &stage.list_users_assertions {
                if assertion.error_code.is_some() {
                    continue;
                }
                let ctx: Vec<RelationshipTuple> = assertion
                    .contextual_tuples
                    .iter()
                    .map(RelationshipTuple::from)
                    .collect();
                let object = Object::parse(&assertion.request.object).unwrap();
                let listed = engine
                    .list_subjects_with_tuples(
                        &object,
                        &assertion.request.relation,
                        &assertion.request.filters,
                        &ctx,
                    )
                    .unwrap();
                list_subject_checks += 1;

                // Strictly sorted (wildcard-first, then canonical ascending) & deduped
                let listed_forms: Vec<String> =
                    listed.iter().map(Subject::to_string_form).collect();
                let sorted_ok = listed.windows(2).all(|w| {
                    let ord = w[1]
                        .is_wildcard()
                        .cmp(&w[0].is_wildcard())
                        .then_with(|| w[0].to_string_form().cmp(&w[1].to_string_form()));
                    ord == std::cmp::Ordering::Less
                });
                if !sorted_ok {
                    failures.push(format!(
                        "{} / {} / stage {}: list_subjects not strictly wildcard-first sorted: {:?}",
                        fixture.file_name, fixture.case.name, stage_index, listed_forms
                    ));
                }

                // Paging with limit=1 and limit=2 reproduces exact list
                for page_size in [1, 2] {
                    let paged = collect_all_subject_pages(
                        &engine,
                        &object,
                        &assertion.request.relation,
                        &assertion.request.filters,
                        page_size,
                        &ctx,
                    )
                    .unwrap();
                    if paged != listed_forms {
                        failures.push(format!(
                            "{} / {} / stage {}: list_subjects page({page_size}) mismatch: got {:?}, expected {:?}",
                            fixture.file_name, fixture.case.name, stage_index, paged, listed_forms
                        ));
                    }
                }

                let listed_set: BTreeSet<Subject> = listed.iter().cloned().collect();
                // Soundness: every listed concrete/userset subject passes check;
                // every listed wildcard grants an unseen fresh probe subject.
                for subj in &listed {
                    if subj.is_wildcard() {
                        let probe = Subject::new(subj.type_name(), "__parity_probe_fresh__");
                        let allowed = engine
                            .check_with_tuples(&probe, &assertion.request.relation, &object, &ctx)
                            .unwrap();
                        if !allowed {
                            failures.push(format!(
                                "{} / {} / stage {}: list_subjects returned {} but check denied fresh probe",
                                fixture.file_name, fixture.case.name, stage_index, subj
                            ));
                        }
                    } else {
                        let allowed = engine
                            .check_with_tuples(subj, &assertion.request.relation, &object, &ctx)
                            .unwrap();
                        if !allowed {
                            failures.push(format!(
                                "{} / {} / stage {}: list_subjects returned {} but check denied",
                                fixture.file_name, fixture.case.name, stage_index, subj
                            ));
                        }
                    }
                }

                // Completeness for concrete type filters
                for filter in &assertion.request.filters {
                    if filter.contains('#') {
                        continue;
                    }
                    let wildcard = Subject::new(filter, "*");
                    let has_wildcard = listed_set.contains(&wildcard);
                    if !has_wildcard {
                        let probe = Subject::new(filter, "__parity_probe_fresh__");
                        let probe_allowed = engine
                            .check_with_tuples(&probe, &assertion.request.relation, &object, &ctx)
                            .unwrap();
                        if probe_allowed {
                            failures.push(format!(
                                "{} / {} / stage {}: check allowed fresh probe {} but list_subjects omitted {}",
                                fixture.file_name, fixture.case.name, stage_index, probe, wildcard
                            ));
                        }
                    }
                    for candidate in stage_concrete_subjects_of_type(&tuples, &ctx, filter) {
                        let allowed = engine
                            .check_with_tuples(
                                &candidate,
                                &assertion.request.relation,
                                &object,
                                &ctx,
                            )
                            .unwrap();
                        if allowed && !has_wildcard && !listed_set.contains(&candidate) {
                            failures.push(format!(
                                "{} / {} / stage {}: check allowed {} on {}#{} but list_subjects omitted it",
                                fixture.file_name,
                                fixture.case.name,
                                stage_index,
                                candidate,
                                object,
                                assertion.request.relation
                            ));
                        }
                        if !allowed && listed_set.contains(&candidate) {
                            failures.push(format!(
                                "{} / {} / stage {}: check denied {} on {}#{} but list_subjects included it",
                                fixture.file_name,
                                fixture.case.name,
                                stage_index,
                                candidate,
                                object,
                                assertion.request.relation
                            ));
                        }
                    }
                }
            }

            // 3. Cross-check checkAssertions against list_objects and list_subjects
            for assertion in &stage.check_assertions {
                if assertion.error_code.is_some() {
                    continue;
                }
                let expected = assertion.expectation.unwrap_or(false);
                let ctx: Vec<RelationshipTuple> = assertion
                    .contextual_tuples
                    .iter()
                    .map(RelationshipTuple::from)
                    .collect();
                let subject = Subject::parse(&assertion.tuple.user).unwrap();
                let object = Object::parse(&assertion.tuple.object).unwrap();
                if subject.is_wildcard() {
                    continue;
                }
                check_cross_checks += 1;

                if let Ok(objs) = engine.list_objects_with_tuples(
                    &subject,
                    &assertion.tuple.relation,
                    &object.type_name,
                    &ctx,
                ) {
                    let listed_has_obj = objs.iter().any(|id| id == &object.id);
                    // Only assert inclusion if object is actually present in store/context or userset self
                    let obj_known = stage_object_ids_of_type(&tuples, &ctx, &object.type_name)
                        .contains(&object.id)
                        || (subject.is_userset()
                            && subject.type_name() == object.type_name
                            && subject.id() == object.id);
                    if expected && obj_known && !listed_has_obj {
                        failures.push(format!(
                            "{} / {} / stage {}: check({} {} {}) = true but list_objects omitted {}",
                            fixture.file_name,
                            fixture.case.name,
                            stage_index,
                            subject,
                            assertion.tuple.relation,
                            object,
                            object.id
                        ));
                    }
                    if !expected && listed_has_obj {
                        failures.push(format!(
                            "{} / {} / stage {}: check({} {} {}) = false but list_objects included {}",
                            fixture.file_name,
                            fixture.case.name,
                            stage_index,
                            subject,
                            assertion.tuple.relation,
                            object,
                            object.id
                        ));
                    }
                }

                let filter = match &subject.relation {
                    Some(rel) => format!("{}#{rel}", subject.type_name()),
                    None => subject.type_name().to_string(),
                };
                if let Ok(subs) = engine.list_subjects_with_tuples(
                    &object,
                    &assertion.tuple.relation,
                    &[filter],
                    &ctx,
                ) {
                    let wildcard = Subject::new(subject.type_name(), "*");
                    let has_subj = subs.contains(&subject);
                    let has_wc = !subject.is_userset() && subs.contains(&wildcard);
                    if expected && !has_subj && !has_wc {
                        failures.push(format!(
                            "{} / {} / stage {}: check({} {} {}) = true but list_subjects omitted it (got {:?})",
                            fixture.file_name,
                            fixture.case.name,
                            stage_index,
                            subject,
                            assertion.tuple.relation,
                            object,
                            subs
                        ));
                    }
                    if !expected && has_subj {
                        failures.push(format!(
                            "{} / {} / stage {}: check({} {} {}) = false but list_subjects explicitly listed it",
                            fixture.file_name,
                            fixture.case.name,
                            stage_index,
                            subject,
                            assertion.tuple.relation,
                            object
                        ));
                    }
                }
            }
        }
    }

    assert!(list_object_checks > 0);
    assert!(list_subject_checks > 0);
    assert!(check_cross_checks > 0);
    if !failures.is_empty() {
        let shown = failures
            .iter()
            .take(40)
            .cloned()
            .collect::<Vec<_>>()
            .join("\n");
        panic!(
            "bidirectional parity: {} failures (checked {} list_objects, {} list_subjects, {} check cross-checks):\n{shown}",
            failures.len(),
            list_object_checks,
            list_subject_checks,
            check_cross_checks
        );
    }
    eprintln!(
        "bidirectional parity passed: {list_object_checks} list_objects, {list_subject_checks} list_subjects, {check_cross_checks} check cross-checks"
    );
}
