//! Browser WebAssembly facade for planrs (DR-0081).
//!
//! Owns every `#[wasm_bindgen]` export compiled into `web/src/wasm/planrs.{js,d.ts}`
//! and `planrs_bg.wasm` (built with `wasm-bindgen --out-name planrs`), plus the
//! browser-only workspace core, expression-document, and rich-text adapters.

#[cfg(target_arch = "wasm32")]
pub mod auth;
#[cfg(target_arch = "wasm32")]
pub mod automations;
#[cfg(target_arch = "wasm32")]
pub mod crdt;
pub mod expression;
pub mod rich_text;
pub mod workspace_core;

#[cfg(target_arch = "wasm32")]
pub(crate) fn js_error(error: impl std::fmt::Display) -> wasm_bindgen::JsValue {
    wasm_bindgen::JsValue::from_str(&error.to_string())
}
