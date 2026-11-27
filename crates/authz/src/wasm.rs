//! WebAssembly bindings.
//!
//! The browser keeps the model and the tuple snapshot in its offline database
//! and hands them to this module. All methods are synchronous, so they can be
//! called directly from an event handler.

use wasm_bindgen::prelude::*;

use crate::{Engine, MemoryStore, Model, Object, RelationshipTuple, Subject};

/// A compiled engine usable from JavaScript.
#[wasm_bindgen]
pub struct Authz {
    engine: Engine,
}

#[wasm_bindgen]
impl Authz {
    /// Build an engine from the schema DSL and a JSON array of tuples.
    #[wasm_bindgen(constructor)]
    pub fn new(model_dsl: &str, tuples_json: &str) -> std::result::Result<Authz, JsValue> {
        let model = Model::parse(model_dsl).map_err(to_js)?;
        let store = store_from_json(tuples_json)?;
        let engine = Engine::from_memory(model, store).map_err(to_js)?;
        Ok(Self { engine })
    }

    /// Build an engine from model JSON produced by [`Model::to_json_string`].
    #[wasm_bindgen(js_name = fromModelJson)]
    pub fn from_model_json(
        model_json: &str,
        tuples_json: &str,
    ) -> std::result::Result<Authz, JsValue> {
        let model = Model::from_json(model_json).map_err(to_js)?;
        let store = store_from_json(tuples_json)?;
        let engine = Engine::from_memory(model, store).map_err(to_js)?;
        Ok(Self { engine })
    }

    /// Replace the tuple snapshot.
    pub fn set_tuples(&mut self, tuples_json: &str) -> std::result::Result<(), JsValue> {
        let model = self.engine.model().clone();
        let store = store_from_json(tuples_json)?;
        self.engine = Engine::from_memory(model, store).map_err(to_js)?;
        Ok(())
    }

    /// `check_permission`: `1` or `0`.
    pub fn check_permission(
        &self,
        subject_type: &str,
        subject_id: &str,
        relation: &str,
        object_type: &str,
        object_id: &str,
    ) -> std::result::Result<i32, JsValue> {
        self.engine
            .sql()
            .check_permission(subject_type, subject_id, relation, object_type, object_id)
            .map_err(to_js)
    }

    /// Check with a userset subject such as `group:eng#member`.
    pub fn check_subject(
        &self,
        subject: &str,
        relation: &str,
        object: &str,
    ) -> std::result::Result<bool, JsValue> {
        let subject = Subject::parse(subject).map_err(to_js)?;
        let object = Object::parse(object).map_err(to_js)?;
        self.engine
            .check(&subject, relation, &object)
            .map_err(to_js)
    }

    /// Accessible object ids as a JSON array.
    pub fn list_objects(
        &self,
        subject: &str,
        relation: &str,
        object_type: &str,
    ) -> std::result::Result<JsValue, JsValue> {
        let subject = Subject::parse(subject).map_err(to_js)?;
        let objects = self
            .engine
            .list_objects(&subject, relation, object_type)
            .map_err(to_js)?;
        serde_wasm_bindgen::to_value(&objects).map_err(to_js)
    }

    /// Accessible subjects as a JSON array of subject strings.
    pub fn list_subjects(
        &self,
        object: &str,
        relation: &str,
        filters: JsValue,
    ) -> std::result::Result<JsValue, JsValue> {
        let object = Object::parse(object).map_err(to_js)?;
        let filters: Vec<String> = serde_wasm_bindgen::from_value(filters).map_err(to_js)?;
        let subjects = self
            .engine
            .list_subjects(&object, relation, &filters)
            .map_err(to_js)?;
        let subjects: Vec<String> = subjects
            .into_iter()
            .map(|subject| subject.to_string_form())
            .collect();
        serde_wasm_bindgen::to_value(&subjects).map_err(to_js)
    }

    /// The model as JSON.
    pub fn model_json(&self) -> String {
        self.engine.model().to_json_string()
    }
}

fn store_from_json(json: &str) -> std::result::Result<MemoryStore, JsValue> {
    let tuples: Vec<RelationshipTuple> = serde_json::from_str(json).map_err(to_js)?;
    MemoryStore::from_wire(tuples).map_err(to_js)
}

fn to_js(error: impl ToString) -> JsValue {
    JsValue::from_str(&error.to_string())
}
