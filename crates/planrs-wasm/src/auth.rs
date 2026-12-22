use planrs_api::DocumentId;
use planrs_auth::{AUTH_MODEL, AccessControl, AccessRelation, DocumentMeta, Principal};
use wasm_bindgen::prelude::*;

use crate::js_error;

#[wasm_bindgen(js_name = authModel)]
pub fn auth_model() -> String {
    AUTH_MODEL.to_string()
}

#[wasm_bindgen]
pub struct WasmAccessControl {
    inner: AccessControl,
}

#[wasm_bindgen]
impl WasmAccessControl {
    #[wasm_bindgen(constructor)]
    pub fn new(
        groups_json: &str,
        relations_json: &str,
        documents_json: &str,
    ) -> Result<Self, JsValue> {
        let groups: Option<Vec<String>> = serde_json::from_str(groups_json).map_err(js_error)?;
        let relations: Vec<AccessRelation> =
            serde_json::from_str(relations_json).map_err(js_error)?;
        let documents: Vec<DocumentMeta> =
            serde_json::from_str(documents_json).map_err(js_error)?;
        let principal = match groups {
            Some(groups) => Principal::authenticated(groups),
            None => Principal::Public,
        };
        Ok(Self {
            inner: AccessControl::for_principal(principal, relations, documents),
        })
    }

    #[wasm_bindgen(js_name = isAdmin)]
    pub fn is_admin(&self) -> bool {
        self.inner.is_admin()
    }

    #[wasm_bindgen(js_name = canManageUsers)]
    pub fn can_manage_users(&self) -> bool {
        self.inner.can_manage_users()
    }

    #[wasm_bindgen(js_name = canManageFolders)]
    pub fn can_manage_folders(&self) -> bool {
        self.inner.can_manage_folders()
    }

    #[wasm_bindgen(js_name = canShare)]
    pub fn can_share(&self) -> bool {
        self.inner.can_share()
    }

    #[wasm_bindgen(js_name = canReadDocument)]
    pub fn can_read_document(&self, document_json: &str) -> Result<bool, JsValue> {
        let document: DocumentMeta = serde_json::from_str(document_json).map_err(js_error)?;
        Ok(self.inner.can_read_document(&document))
    }

    #[wasm_bindgen(js_name = canWriteDocument)]
    pub fn can_write_document(&self, document_json: &str) -> Result<bool, JsValue> {
        let document: DocumentMeta = serde_json::from_str(document_json).map_err(js_error)?;
        Ok(self.inner.can_write_document(&document))
    }

    #[wasm_bindgen(js_name = hasDocument)]
    pub fn has_document(&self, id: &str) -> bool {
        DocumentId::parse(id).is_ok_and(|id| self.inner.has_document(id))
    }

    #[wasm_bindgen(js_name = canReadDocumentById)]
    pub fn can_read_document_by_id(&self, id: &str) -> bool {
        DocumentId::parse(id).is_ok_and(|id| self.inner.can_read_document_id(id))
    }

    #[wasm_bindgen(js_name = canWriteDocumentById)]
    pub fn can_write_document_by_id(&self, id: &str) -> bool {
        DocumentId::parse(id).is_ok_and(|id| self.inner.can_write_document_id(id))
    }

    #[wasm_bindgen(js_name = isDocumentOwner)]
    pub fn is_document_owner(&self, document_json: &str) -> Result<bool, JsValue> {
        let document: DocumentMeta = serde_json::from_str(document_json).map_err(js_error)?;
        Ok(self.inner.is_document_owner(&document))
    }

    #[wasm_bindgen(js_name = isDocumentOwnerById)]
    pub fn is_document_owner_by_id(&self, id: &str) -> bool {
        DocumentId::parse(id).is_ok_and(|id| self.inner.is_document_owner_by_id(id))
    }

    #[wasm_bindgen(js_name = canReadFolder)]
    pub fn can_read_folder(&self, key: &str) -> bool {
        self.inner.can_read_folder(key)
    }

    #[wasm_bindgen(js_name = canWriteFolder)]
    pub fn can_write_folder(&self, key: &str) -> bool {
        self.inner.can_write_folder(key)
    }

    #[wasm_bindgen(js_name = canCreateFolder)]
    pub fn can_create_folder(&self, key: &str) -> bool {
        self.inner.can_create_folder(key)
    }

    #[wasm_bindgen(js_name = isFolderOwner)]
    pub fn is_folder_owner(&self, key: &str) -> bool {
        self.inner.is_folder_owner(key)
    }
}
#[wasm_bindgen(js_name = resolveInheritedRelations)]
pub fn resolve_inherited_relations_wasm(
    chain_json: &str,
    folder_relations_json: &str,
    system_relations_json: &str,
) -> Result<String, JsValue> {
    let chain: Vec<String> = serde_json::from_str(chain_json).map_err(js_error)?;
    let folder_relations: Vec<AccessRelation> =
        serde_json::from_str(folder_relations_json).map_err(js_error)?;
    let system_relations: Vec<AccessRelation> =
        serde_json::from_str(system_relations_json).map_err(js_error)?;
    let resolved =
        planrs_auth::resolve_inherited_relations(&chain, &folder_relations, &system_relations);
    serde_json::to_string(&resolved).map_err(js_error)
}
#[wasm_bindgen(js_name = localCredentialVerifier)]
pub fn local_credential_verifier_wasm(password: &str, salt: &str) -> String {
    planrs_auth::local_credential_verifier(password, salt)
}

#[wasm_bindgen(js_name = verifyLocalCredential)]
pub fn verify_local_credential_wasm(password: &str, salt: &str, verifier: &str) -> bool {
    planrs_auth::verify_local_credential(password, salt, verifier)
}
