//! `planrs-plugin`: packs, signs, and inspects plugin files, makes developer
//! signing keys, and keeps a format-v2 plugin store index (DR-0072, DR-0084).
//!
//! ```text
//! planrs-plugin pack --component <in.wasm> --manifest <planrs-plugin.toml> --wit <dir> --out <out.wasm>
//! planrs-plugin sign --plugin-file <packed.wasm> --key <secret-key-file> [--out <file.sig>]
//! planrs-plugin inspect <file.wasm>
//! planrs-plugin keygen
//! planrs-plugin index-add --index <index.json> --plugin-file <packed.wasm> --url <url> [--signature <file.sig>] [--name <index name>] [--description <text>]
//! ```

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

mod cli {
    use std::collections::BTreeMap;
    use std::io::Write as _;
    use std::path::{Path, PathBuf};

    use planrs_plugins::index::{
        INDEX_VERSION, Index, IndexPlugin, IndexVersion, generate_keypair, key_fingerprint,
        public_key_of, sign_artifact, verify_artifact,
    };
    use planrs_plugins::{inspect, pack_with_dir, read_manifest, sha256_hex};

    const USAGE: &str = "usage:
  planrs-plugin pack --component <in.wasm> --manifest <planrs-plugin.toml> --wit <dir> --out <out.wasm>
  planrs-plugin sign --plugin-file <packed.wasm> --key <secret-key-file> [--out <file.sig>]
  planrs-plugin inspect <file.wasm>
  planrs-plugin keygen
  planrs-plugin index-add --index <index.json> --plugin-file <packed.wasm> --url <url> [--signature <file.sig>] [--name <index name>] [--description <text>]";

    pub(crate) fn run(args: &[String]) -> Result<(), String> {
        let Some((command, rest)) = args.split_first() else {
            return Err(USAGE.to_owned());
        };
        match command.as_str() {
            "pack" => pack_command(&options(rest)?),
            "sign" => sign_command(&options(rest)?),
            "inspect" => match rest {
                [file] => inspect_command(Path::new(file)),
                _ => Err(USAGE.to_owned()),
            },
            "keygen" => keygen(),
            "index-add" => index_add(&options(rest)?),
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

    fn default_sig_path(plugin_path: &Path) -> PathBuf {
        let mut sig = plugin_path.as_os_str().to_owned();
        sig.push(".sig");
        PathBuf::from(sig)
    }

    fn pack_command(options: &BTreeMap<String, String>) -> Result<(), String> {
        let component = read(Path::new(option(options, "component")?))?;
        let manifest_path = Path::new(option(options, "manifest")?);
        let manifest = String::from_utf8(read(manifest_path)?)
            .map_err(|_| format!("{}: not UTF-8", manifest_path.display()))?;
        let wit = PathBuf::from(option(options, "wit")?);
        let out_path = PathBuf::from(option(options, "out")?);
        let packed = pack_with_dir(&component, &manifest, manifest_path.parent(), &wit)
            .map_err(|error| error.to_string())?;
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

    fn sign_command(options: &BTreeMap<String, String>) -> Result<(), String> {
        let plugin_path = Path::new(option(options, "plugin-file")?);
        let key_path = Path::new(option(options, "key")?);
        let key_text = String::from_utf8(read(key_path)?)
            .map_err(|_| format!("{}: not UTF-8", key_path.display()))?;
        let secret = key_text
            .lines()
            .map(str::trim)
            .find(|line| !line.is_empty() && !line.starts_with('#'))
            .ok_or_else(|| format!("{}: no key", key_path.display()))?;
        let file = read(plugin_path)?;
        let manifest = read_manifest(&file).map_err(|error| error.to_string())?;
        let public = public_key_of(secret).map_err(|error| error.to_string())?;
        if manifest.plugin.public_key.trim().is_empty() {
            return Err(format!(
                "{}: manifest has no `public_key`; set `public_key = \"{public}\"` in [plugin] and pack again",
                plugin_path.display()
            ));
        }
        if manifest.plugin.public_key.trim() != public {
            return Err(format!(
                "{}: manifest public_key `{}` does not match signing key's public key `{public}`",
                plugin_path.display(),
                manifest.plugin.public_key
            ));
        }
        let signature = sign_artifact(&file, secret).map_err(|error| error.to_string())?;
        verify_artifact(&file, &signature, &public).map_err(|error| error.to_string())?;
        let signature_path = options
            .get("out")
            .map_or_else(|| default_sig_path(plugin_path), PathBuf::from);
        write(&signature_path, format!("{signature}\n").as_bytes())?;
        let fingerprint = key_fingerprint(&public).map_err(|error| error.to_string())?;
        out(&format!(
            "{} (public key {public}, fingerprint {fingerprint})",
            signature_path.display()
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
        let fingerprint = key_fingerprint(&public).map_err(|error| error.to_string())?;
        out(&format!(
            "secret: {secret}\npublic: {public}\nfingerprint: {fingerprint}"
        ))
    }

    fn index_add(options: &BTreeMap<String, String>) -> Result<(), String> {
        let index_path = Path::new(option(options, "index")?);
        let plugin_path = Path::new(option(options, "plugin-file")?);
        let file = read(plugin_path)?;
        let url = option(options, "url")?.to_owned();
        let inspected = inspect(&file).map_err(|problems| problems.join(" "))?;
        let manifest = inspected.manifest;
        let info = &manifest.plugin;
        let public_key = info.public_key.trim().to_owned();
        if public_key.is_empty() {
            return Err(format!(
                "{}: manifest must declare [plugin] `public_key` before adding to an index",
                plugin_path.display()
            ));
        }
        let sig_path = options
            .get("signature")
            .map_or_else(|| default_sig_path(plugin_path), PathBuf::from);
        let signature = String::from_utf8(read(&sig_path)?)
            .map_err(|_| format!("{}: not UTF-8", sig_path.display()))?
            .trim()
            .to_owned();
        verify_artifact(&file, &signature, &public_key).map_err(|error| {
            format!(
                "{} / {}: {error}",
                plugin_path.display(),
                sig_path.display()
            )
        })?;

        let mut index = if index_path.exists() {
            Index::from_json(&read(index_path)?).map_err(|error| error.to_string())?
        } else {
            Index {
                version: INDEX_VERSION,
                name: options
                    .get("name")
                    .cloned()
                    .unwrap_or_else(|| "planrs plugins".to_owned()),
                description: options.get("description").cloned().unwrap_or_default(),
                plugins: Vec::new(),
            }
        };
        if let Some(name) = options.get("name") {
            index.name.clone_from(name);
        }
        if let Some(description) = options.get("description") {
            index.description.clone_from(description);
        }

        let capabilities = manifest.effective_capabilities_for(
            !inspected.functions.is_empty(),
            !inspected.triggers.is_empty(),
        );
        let position = index.plugins.iter().position(|plugin| plugin.id == info.id);
        let plugin = if let Some(position) = position {
            let existing = &mut index.plugins[position];
            if existing.public_key != public_key {
                return Err(format!(
                    "{}: existing plugin `{}` has public_key `{}`, which differs from `{public_key}`",
                    index_path.display(),
                    info.id,
                    existing.public_key
                ));
            }
            existing
        } else {
            index.plugins.push(IndexPlugin {
                id: info.id.clone(),
                name: String::new(),
                summary: String::new(),
                publisher: String::new(),
                homepage: String::new(),
                license: String::new(),
                public_key,
                icon: None,
                capabilities: Vec::new(),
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
        plugin.icon.clone_from(&info.icon);
        plugin.capabilities = capabilities;
        let entry = IndexVersion {
            version: info.version.clone(),
            url,
            sha256: sha256_hex(&file),
            size: file.len() as u64,
            host: info.host.clone(),
            signature,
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
            "{}: {} {}",
            index_path.display(),
            info.id,
            info.version
        ))
    }
}
