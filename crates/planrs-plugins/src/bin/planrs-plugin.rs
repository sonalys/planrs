//! `planrs-plugin`: packs and inspects plugin files, makes signing keys,
//! and keeps a signed index (DR-0072).
//!
//! ```text
//! planrs-plugin pack --component <in.wasm> --manifest <planrs-plugin.toml> --wit <dir> --out <out.wasm>
//! planrs-plugin inspect <file.wasm>
//! planrs-plugin keygen
//! planrs-plugin index-add --index <index.json> --plugin-file <packed.wasm> --url <url> [--name <index name>]
//! planrs-plugin index-sign --index <index.json> --key <secret-key-file>
//! ```

#[cfg(target_arch = "wasm32")]
fn main() {}

#[cfg(not(target_arch = "wasm32"))]
fn main() -> std::process::ExitCode {
    use std::io::Write as _;

    let args = std::env::args().skip(1).collect::<Vec<_>>();
    match cli::run(&args) {
        Ok(()) => std::process::ExitCode::SUCCESS,
        Err(message) => {
            let _ = writeln!(std::io::stderr(), "planrs-plugin: {message}");
            std::process::ExitCode::FAILURE
        }
    }
}

#[cfg(not(target_arch = "wasm32"))]
mod cli {
    use std::collections::BTreeMap;
    use std::io::Write as _;
    use std::path::{Path, PathBuf};

    use planrs_plugins::index::{
        INDEX_VERSION, Index, IndexPlugin, IndexVersion, generate_keypair, public_key_of,
        sign_index, verify_index,
    };
    use planrs_plugins::{inspect, pack, read_manifest, sha256_hex};

    const USAGE: &str = "usage:
  planrs-plugin pack --component <in.wasm> --manifest <planrs-plugin.toml> --wit <dir> --out <out.wasm>
  planrs-plugin inspect <file.wasm>
  planrs-plugin keygen
  planrs-plugin index-add --index <index.json> --plugin-file <packed.wasm> --url <url> [--name <index name>]
  planrs-plugin index-sign --index <index.json> --key <secret-key-file>";

    pub(crate) fn run(args: &[String]) -> Result<(), String> {
        let Some((command, rest)) = args.split_first() else {
            return Err(USAGE.to_owned());
        };
        match command.as_str() {
            "pack" => pack_command(&options(rest)?),
            "inspect" => match rest {
                [file] => inspect_command(Path::new(file)),
                _ => Err(USAGE.to_owned()),
            },
            "keygen" => keygen(),
            "index-add" => index_add(&options(rest)?),
            "index-sign" => index_sign(&options(rest)?),
            "help" | "--help" | "-h" => out(USAGE),
            _ => Err(USAGE.to_owned()),
        }
    }

    /// `--name value` pairs.
    fn options(args: &[String]) -> Result<BTreeMap<String, String>, String> {
        let mut options = BTreeMap::new();
        let mut args = args.iter();
        while let Some(name) = args.next() {
            let Some(name) = name.strip_prefix("--") else {
                return Err(format!("unexpected `{name}`\n{USAGE}"));
            };
            let value = args
                .next()
                .ok_or_else(|| format!("`--{name}` needs a value\n{USAGE}"))?;
            options.insert(name.to_owned(), value.clone());
        }
        Ok(options)
    }

    fn option<'o>(options: &'o BTreeMap<String, String>, name: &str) -> Result<&'o str, String> {
        options
            .get(name)
            .map(String::as_str)
            .ok_or_else(|| format!("`--{name}` is required\n{USAGE}"))
    }

    fn read(path: &Path) -> Result<Vec<u8>, String> {
        std::fs::read(path).map_err(|error| format!("{}: {error}", path.display()))
    }

    fn write(path: &Path, bytes: &[u8]) -> Result<(), String> {
        std::fs::write(path, bytes).map_err(|error| format!("{}: {error}", path.display()))
    }

    fn out(text: &str) -> Result<(), String> {
        writeln!(std::io::stdout(), "{text}").map_err(|error| error.to_string())
    }

    fn pack_command(options: &BTreeMap<String, String>) -> Result<(), String> {
        let component = read(Path::new(option(options, "component")?))?;
        let manifest_path = Path::new(option(options, "manifest")?);
        let manifest = String::from_utf8(read(manifest_path)?)
            .map_err(|_| format!("{}: not UTF-8", manifest_path.display()))?;
        let wit = PathBuf::from(option(options, "wit")?);
        let out_path = PathBuf::from(option(options, "out")?);
        let packed = pack(&component, &manifest, &wit).map_err(|error| error.to_string())?;
        if let Some(parent) = out_path
            .parent()
            .filter(|parent| !parent.as_os_str().is_empty())
        {
            std::fs::create_dir_all(parent)
                .map_err(|error| format!("{}: {error}", parent.display()))?;
        }
        write(&out_path, &packed)?;
        out(&format!(
            "{} ({} bytes, sha256 {})",
            out_path.display(),
            packed.len(),
            sha256_hex(&packed)
        ))
    }

    fn inspect_command(path: &Path) -> Result<(), String> {
        let bytes = read(path)?;
        match inspect(&bytes) {
            Ok(inspected) => {
                out(&serde_json::to_string_pretty(&inspected).map_err(|error| error.to_string())?)
            }
            Err(problems) => Err(format!(
                "{} cannot be installed:\n- {}",
                path.display(),
                problems.join("\n- ")
            )),
        }
    }

    fn keygen() -> Result<(), String> {
        let (secret, public) = generate_keypair();
        out(&format!("secret: {secret}\npublic: {public}"))
    }

    fn index_add(options: &BTreeMap<String, String>) -> Result<(), String> {
        let index_path = Path::new(option(options, "index")?);
        let file = read(Path::new(option(options, "plugin-file")?))?;
        let url = option(options, "url")?.to_owned();
        let manifest = read_manifest(&file).map_err(|error| error.to_string())?;
        let mut index = if index_path.exists() {
            Index::from_json(&read(index_path)?).map_err(|error| error.to_string())?
        } else {
            Index {
                version: INDEX_VERSION,
                name: options
                    .get("name")
                    .cloned()
                    .unwrap_or_else(|| "planrs plugins".to_owned()),
                plugins: Vec::new(),
            }
        };
        if let Some(name) = options.get("name") {
            index.name.clone_from(name);
        }

        let info = &manifest.plugin;
        let position = index.plugins.iter().position(|plugin| plugin.id == info.id);
        let plugin = if let Some(position) = position {
            &mut index.plugins[position]
        } else {
            index.plugins.push(IndexPlugin {
                id: info.id.clone(),
                name: String::new(),
                summary: String::new(),
                publisher: String::new(),
                homepage: String::new(),
                license: String::new(),
                versions: Vec::new(),
            });
            let last = index.plugins.len() - 1;
            &mut index.plugins[last]
        };
        plugin.name.clone_from(&info.name);
        plugin.summary.clone_from(&info.summary);
        plugin.publisher.clone_from(&info.publisher);
        plugin.homepage.clone_from(&info.homepage);
        plugin.license.clone_from(&info.license);
        let entry = IndexVersion {
            version: info.version.clone(),
            url,
            sha256: sha256_hex(&file),
            size: file.len() as u64,
            host: info.host.clone(),
        };
        match plugin
            .versions
            .iter_mut()
            .find(|version| version.version == entry.version)
        {
            Some(existing) => *existing = entry,
            None => plugin.versions.push(entry),
        }
        write(index_path, &index.to_json())?;
        out(&format!(
            "{}: {} {} (sign it again with `index-sign`)",
            index_path.display(),
            info.id,
            info.version
        ))
    }

    fn index_sign(options: &BTreeMap<String, String>) -> Result<(), String> {
        let index_path = Path::new(option(options, "index")?);
        let key_path = Path::new(option(options, "key")?);
        let key_text = String::from_utf8(read(key_path)?)
            .map_err(|_| format!("{}: not UTF-8", key_path.display()))?;
        let secret = key_text
            .lines()
            .map(str::trim)
            .find(|line| !line.is_empty() && !line.starts_with('#'))
            .ok_or_else(|| format!("{}: no key", key_path.display()))?;
        let index = read(index_path)?;
        let signature = sign_index(&index, secret).map_err(|error| error.to_string())?;
        let public = public_key_of(secret).map_err(|error| error.to_string())?;
        verify_index(&index, &signature, &public).map_err(|error| error.to_string())?;
        let mut signature_path = index_path.as_os_str().to_owned();
        signature_path.push(".sig");
        let signature_path = PathBuf::from(signature_path);
        write(&signature_path, format!("{signature}\n").as_bytes())?;
        out(&format!(
            "{} (public key {public})",
            signature_path.display()
        ))
    }
}
