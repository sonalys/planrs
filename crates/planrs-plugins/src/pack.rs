use std::path::Path;

use wit_parser::Resolve;

use crate::inspect::inspect;
use crate::manifest::{
    Docs, FunctionDocs, Manifest, ManifestError, SECTION, TriggerDocs, manifest_section,
    read_manifest,
};
use crate::shape::{field_docs, one_paragraph};
#[derive(Debug, thiserror::Error)]
pub enum PackError {
    #[error(transparent)]
    Manifest(#[from] ManifestError),
    #[error("The component already has a `planrs-plugin` section: pack the component as built.")]
    AlreadyPacked,
    #[error("The WIT in {dir} cannot be read: {message}")]
    Wit { dir: String, message: String },
    #[error("The packed file would be refused: {}", .0.join(" "))]
    Refused(Vec<String>),
}
pub fn pack(component: &[u8], manifest_toml: &str, wit_dir: &Path) -> Result<Vec<u8>, PackError> {
    pack_with_dir(component, manifest_toml, None, wit_dir)
}
pub fn pack_with_dir(
    component: &[u8],
    manifest_toml: &str,
    manifest_dir: Option<&Path>,
    wit_dir: &Path,
) -> Result<Vec<u8>, PackError> {
    let mut manifest = Manifest::from_toml_in_dir(manifest_toml, manifest_dir)?;
    if manifest_section(component)?.is_some() {
        return Err(PackError::AlreadyPacked);
    }
    let docs = wit_docs(wit_dir)?;
    merge_docs(&mut manifest.docs, docs);

    let mut packed = component.to_vec();
    append_custom_section(&mut packed, SECTION, &manifest.to_json());

    read_manifest(&packed)?;
    inspect(&packed).map_err(PackError::Refused)?;
    Ok(packed)
}
pub(crate) fn append_custom_section(wasm: &mut Vec<u8>, name: &str, data: &[u8]) {
    let mut body = Vec::with_capacity(name.len() + data.len() + 5);
    leb128(&mut body, name.len());
    body.extend_from_slice(name.as_bytes());
    body.extend_from_slice(data);
    wasm.push(0);
    leb128(wasm, body.len());
    wasm.extend_from_slice(&body);
}
fn leb128(out: &mut Vec<u8>, mut value: usize) {
    loop {
        let byte = u8::try_from(value & 0x7f).unwrap_or_default();
        value >>= 7;
        if value == 0 {
            out.push(byte);
            return;
        }
        out.push(byte | 0x80);
    }
}
fn wit_docs(dir: &Path) -> Result<Docs, PackError> {
    let wit_error = |message: String| PackError::Wit {
        dir: dir.display().to_string(),
        message,
    };
    let mut resolve = Resolve::default();
    let (package, _) = resolve
        .push_dir(dir)
        .map_err(|error| wit_error(format!("{error:#}")))?;
    let mut docs = Docs::default();
    for (name, interface) in &resolve.packages[package].interfaces {
        match name.as_str() {
            "queries" | "commands" => {
                for function in resolve.interfaces[*interface].functions.values() {
                    let mut entry = FunctionDocs {
                        about: function
                            .docs
                            .contents
                            .as_deref()
                            .map_or_default(one_paragraph),
                        ..FunctionDocs::default()
                    };
                    if let Some(result) = &function.result {
                        field_docs(&resolve, result, "", &mut entry.fields, 0);
                    }
                    docs.functions.insert(function.name.clone(), entry);
                }
            }
            "triggers" => {
                for function in resolve.interfaces[*interface].functions.values() {
                    let mut entry = TriggerDocs {
                        about: function
                            .docs
                            .contents
                            .as_deref()
                            .map_or_default(one_paragraph),
                        ..TriggerDocs::default()
                    };
                    if let Some(payload_param) = function.params.last() {
                        field_docs(&resolve, &payload_param.ty, "", &mut entry.fields, 0);
                    }
                    docs.triggers.insert(function.name.clone(), entry);
                }
            }
            _ => {}
        }
    }
    Ok(docs)
}
fn merge_docs(written: &mut Docs, from_wit: Docs) {
    for (name, wit) in from_wit.functions {
        let entry = written.functions.entry(name).or_default();
        if entry.about.is_empty() {
            entry.about = wit.about;
        }
        for (key, text) in wit.params {
            entry.params.entry(key).or_insert(text);
        }
        for (key, text) in wit.fields {
            entry.fields.entry(key).or_insert(text);
        }
    }
    for (name, wit) in from_wit.triggers {
        let entry = written.triggers.entry(name).or_default();
        if entry.about.is_empty() {
            entry.about = wit.about;
        }
        for (key, text) in wit.params {
            entry.params.entry(key).or_insert(text);
        }
        for (key, text) in wit.fields {
            entry.fields.entry(key).or_insert(text);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn leb128_writes_seven_bits_a_byte() {
        let encode = |value| {
            let mut out = Vec::new();
            leb128(&mut out, value);
            out
        };
        assert_eq!(encode(0), [0]);
        assert_eq!(encode(127), [0x7f]);
        assert_eq!(encode(128), [0x80, 0x01]);
        assert_eq!(encode(624_485), [0xe5, 0x8e, 0x26]);
    }
}
