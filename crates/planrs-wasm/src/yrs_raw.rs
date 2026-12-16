use yrs::updates::decoder::Decode;
use yrs::updates::encoder::Encode;
use yrs::{Any, Doc, Map, OffsetKind, Options, ReadTxn, StateVector, Transact, Update};

pub fn merge_updates_packed(packed: &[u8]) -> Result<Vec<u8>, String> {
    if packed.len() < 4 {
        return Err("packed updates buffer too short".to_owned());
    }
    let count = u32::from_le_bytes([packed[0], packed[1], packed[2], packed[3]]) as usize;
    if count == 0 {
        if packed.len() != 4 {
            return Err("trailing bytes in packed updates buffer".to_owned());
        }
        return Ok(vec![0, 0]);
    }
    let mut slices: Vec<&[u8]> = Vec::with_capacity(count);
    let mut cursor = 4_usize;
    for _ in 0..count {
        if cursor + 4 > packed.len() {
            return Err("truncated update length".to_owned());
        }
        let len = u32::from_le_bytes([
            packed[cursor],
            packed[cursor + 1],
            packed[cursor + 2],
            packed[cursor + 3],
        ]) as usize;
        cursor += 4;
        if cursor + len > packed.len() {
            return Err("truncated update slice".to_owned());
        }
        slices.push(&packed[cursor..cursor + len]);
        cursor += len;
    }
    if cursor != packed.len() {
        return Err("trailing bytes in packed updates buffer".to_owned());
    }
    if slices.len() == 1 {
        return Ok(slices[0].to_vec());
    }
    yrs::merge_updates_v1(slices).map_err(|error| error.to_string())
}

pub fn merge_two_updates(first: &[u8], second: &[u8]) -> Result<Vec<u8>, String> {
    yrs::merge_updates_v1([first, second]).map_err(|error| error.to_string())
}

pub struct RawYrsDoc {
    doc: Doc,
}

impl Default for RawYrsDoc {
    fn default() -> Self {
        Self::new()
    }
}

impl RawYrsDoc {
    pub fn new() -> Self {
        Self {
            doc: Doc::with_options(Options {
                offset_kind: OffsetKind::Utf16,
                ..Options::default()
            }),
        }
    }

    pub fn from_state(state: &[u8]) -> Result<Self, String> {
        let mut doc = Self::new();
        doc.apply_update(state)?;
        Ok(doc)
    }

    pub fn apply_update(&mut self, update: &[u8]) -> Result<(), String> {
        let decoded = Update::decode_v1(update).map_err(|error| error.to_string())?;
        self.doc
            .transact_mut()
            .apply_update(decoded)
            .map_err(|error| error.to_string())
    }

    pub fn encode_state(&self) -> Vec<u8> {
        self.doc
            .transact()
            .encode_state_as_update_v1(&StateVector::default())
    }

    pub fn encode_state_vector(&self) -> Vec<u8> {
        self.doc.transact().state_vector().encode_v1()
    }

    pub fn has_missing_updates(&self) -> bool {
        self.doc.transact().has_missing_updates()
    }

    pub fn set_map_json(
        &mut self,
        root_name: &str,
        key: &str,
        value_json: &str,
    ) -> Result<Vec<u8>, String> {
        let value = Any::from_json(value_json).map_err(|error| error.to_string())?;
        let map = self.doc.get_or_insert_map(root_name);
        let before = self.doc.transact().state_vector();
        {
            let mut txn = self.doc.transact_mut();
            map.insert(&mut txn, key, value);
        }
        Ok(self.doc.transact().encode_state_as_update_v1(&before))
    }
}

#[cfg(target_arch = "wasm32")]
pub mod wasm {
    use wasm_bindgen::prelude::*;

    use super::{RawYrsDoc, merge_two_updates, merge_updates_packed};
    use crate::js_error;

    #[wasm_bindgen(js_name = mergeUpdatesPacked)]
    pub fn wasm_merge_updates_packed(packed: &[u8]) -> Result<Vec<u8>, JsValue> {
        merge_updates_packed(packed).map_err(js_error)
    }

    #[wasm_bindgen(js_name = mergeTwoUpdates)]
    pub fn wasm_merge_two_updates(first: &[u8], second: &[u8]) -> Result<Vec<u8>, JsValue> {
        merge_two_updates(first, second).map_err(js_error)
    }

    #[wasm_bindgen]
    pub struct WasmYrsDoc {
        inner: RawYrsDoc,
    }

    impl Default for WasmYrsDoc {
        fn default() -> Self {
            Self::new()
        }
    }

    #[wasm_bindgen]
    impl WasmYrsDoc {
        #[wasm_bindgen(constructor)]
        pub fn new() -> Self {
            Self {
                inner: RawYrsDoc::new(),
            }
        }

        #[wasm_bindgen(js_name = fromState)]
        pub fn from_state(state: &[u8]) -> Result<Self, JsValue> {
            Ok(Self {
                inner: RawYrsDoc::from_state(state).map_err(js_error)?,
            })
        }

        #[wasm_bindgen(js_name = applyUpdate)]
        pub fn apply_update(&mut self, update: &[u8]) -> Result<(), JsValue> {
            self.inner.apply_update(update).map_err(js_error)
        }

        #[wasm_bindgen(js_name = encodeState)]
        #[must_use]
        pub fn encode_state(&self) -> Vec<u8> {
            self.inner.encode_state()
        }

        #[wasm_bindgen(js_name = encodeStateVector)]
        #[must_use]
        pub fn encode_state_vector(&self) -> Vec<u8> {
            self.inner.encode_state_vector()
        }

        #[wasm_bindgen(js_name = hasMissingUpdates)]
        #[must_use]
        pub fn has_missing_updates(&self) -> bool {
            self.inner.has_missing_updates()
        }

        #[wasm_bindgen(js_name = setMapJson)]
        pub fn set_map_json(
            &mut self,
            root_name: &str,
            key: &str,
            value_json: &str,
        ) -> Result<Vec<u8>, JsValue> {
            self.inner
                .set_map_json(root_name, key, value_json)
                .map_err(js_error)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{RawYrsDoc, merge_two_updates, merge_updates_packed};
    use yrs::{Doc, Map, ReadTxn, StateVector, Text, Transact};

    #[test]
    fn raw_yrs_doc_roundtrips_and_merges() -> Result<(), Box<dyn std::error::Error>> {
        let a = Doc::new();
        {
            let m = a.get_or_insert_map("map:properties");
            let mut txn = a.transact_mut();
            m.insert(&mut txn, "title", "Hello");
        }
        let u1 = a
            .transact()
            .encode_state_as_update_v1(&StateVector::default());

        let b = Doc::new();
        {
            let m = b.get_or_insert_map("map:properties");
            let mut txn = b.transact_mut();
            m.insert(&mut txn, "tag", "yrs");
        }
        let u2 = b
            .transact()
            .encode_state_as_update_v1(&StateVector::default());

        let merged_two = merge_two_updates(&u1, &u2)?;
        let mut packed = Vec::new();
        packed.extend_from_slice(&2_u32.to_le_bytes());
        packed.extend_from_slice(&u32::try_from(u1.len())?.to_le_bytes());
        packed.extend_from_slice(&u1);
        packed.extend_from_slice(&u32::try_from(u2.len())?.to_le_bytes());
        packed.extend_from_slice(&u2);
        let merged_packed = merge_updates_packed(&packed)?;

        let from_packed = RawYrsDoc::from_state(&merged_packed)?;
        let from_two = RawYrsDoc::from_state(&merged_two)?;
        assert_eq!(from_packed.encode_state(), from_two.encode_state());
        assert_eq!(
            from_packed.encode_state_vector(),
            from_two.encode_state_vector()
        );
        assert!(!from_packed.has_missing_updates());
        Ok(())
    }

    #[test]
    fn raw_yrs_doc_detects_missing_updates_and_recovers() -> Result<(), Box<dyn std::error::Error>>
    {
        let writer = Doc::new();
        let text = writer.get_or_insert_text("text:body");
        let sv0 = writer.transact().state_vector();
        {
            let mut txn = writer.transact_mut();
            text.insert(&mut txn, 0, "first");
        }
        let u1 = writer.transact().encode_state_as_update_v1(&sv0);
        let sv1 = writer.transact().state_vector();
        {
            let mut txn = writer.transact_mut();
            text.insert(&mut txn, 5, " second");
        }
        let u2 = writer.transact().encode_state_as_update_v1(&sv1);

        let mut replica = RawYrsDoc::new();
        replica.apply_update(&u2)?;
        assert!(replica.has_missing_updates());

        replica.apply_update(&u1)?;
        assert!(!replica.has_missing_updates());
        assert_eq!(
            replica.encode_state(),
            writer
                .transact()
                .encode_state_as_update_v1(&StateVector::default())
        );
        Ok(())
    }

    #[test]
    fn merge_updates_packed_rejects_malformed_frames() {
        assert!(merge_updates_packed(&[]).is_err());
        assert!(merge_updates_packed(&[1, 0, 0, 0]).is_err());
        assert!(merge_updates_packed(&[1, 0, 0, 0, 5, 0, 0, 0, 1, 2]).is_err());
        assert_eq!(merge_updates_packed(&[0, 0, 0, 0]), Ok(vec![0, 0]));
        assert!(merge_updates_packed(&[0, 0, 0, 0, 99]).is_err());
    }
}
