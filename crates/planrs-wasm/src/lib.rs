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

#[cfg(target_arch = "wasm32")]
mod clock {
    use wasm_bindgen::prelude::*;

    #[wasm_bindgen]
    extern "C" {
        #[wasm_bindgen(js_namespace = performance, js_name = now, catch)]
        fn performance_now() -> Result<f64, JsValue>;
    }

    /// Monotonic microsecond clock backed by `performance.now()` (zero extra
    /// Cargo dependencies, no wasm-bindgen `snippets/` directory, falling back
    /// safely to `chrono::Utc::now()` if unavailable; `DR-0096`).
    pub(crate) fn monotonic_now_us() -> u64 {
        let us = match performance_now() {
            Ok(ms) if ms.is_finite() && ms >= 0.0 => ms * 1_000.0,
            _ => {
                let ms = chrono::Utc::now().timestamp_millis().max(0);
                return u64::try_from(ms)
                    .unwrap_or(0)
                    .saturating_mul(1_000)
                    .min(planrs_automation::MAX_JS_SAFE_UINT);
            }
        };
        #[expect(
            clippy::cast_possible_truncation,
            clippy::cast_sign_loss,
            clippy::cast_precision_loss,
            reason = "clamped to non-negative finite microseconds within JS safe int range"
        )]
        let value = us.round().min(planrs_automation::MAX_JS_SAFE_UINT as f64) as u64;
        value
    }
}

#[cfg(target_arch = "wasm32")]
pub(crate) use clock::monotonic_now_us;
