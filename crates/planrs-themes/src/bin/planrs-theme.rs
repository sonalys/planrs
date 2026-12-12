//! `planrs-theme`: validates, signs, and indexes `planrs:theme@1` theme
//! packages and creates developer signing keys (DR-0105, `FR-THEME-011`,
//! `FR-THEME-013`, `FR-THEME-033`).
//!
//! ```text
//! planrs-theme keygen
//! planrs-theme validate <theme.json>
//! planrs-theme sign --theme-file <theme.json> --key <secret-key-file> [--out <file.sig>]
//! planrs-theme index-add --index <index.json> --theme-file <theme.json> --url <url> [--signature <file.sig>] [--name <index name>] [--description <text>]
//! ```

fn main() -> std::process::ExitCode {
    use std::io::Write as _;

    let args = std::env::args().skip(1).collect::<Vec<_>>();
    match cli::run(&args) {
        Ok(()) => std::process::ExitCode::SUCCESS,
        Err(message) => {
            let _ = writeln!(std::io::stderr(), "planrs-theme: {message}");
            std::process::ExitCode::FAILURE
        }
    }
}

mod cli {
    use std::io::Write as _;
    use std::path::{Path, PathBuf};

    use planrs_themes::contrast::audit_theme_contrast;
    use planrs_themes::index::{
        INDEX_VERSION, IndexTheme, IndexVersion, ThemeIndex, generate_keypair, key_fingerprint,
        public_key_of, sign_artifact, verify_artifact,
    };
    use planrs_themes::{parse_and_validate_theme, sha256_hex};

    const USAGE: &str = "usage:
  planrs-theme keygen
  planrs-theme validate <theme.json>
  planrs-theme sign --theme-file <theme.json> --key <secret-key-file> [--out <file.sig>]
  planrs-theme index-add --index <index.json> --theme-file <theme.json> --url <url> [--signature <file.sig>] [--name <name>] [--description <text>]";

    pub(super) fn run(args: &[String]) -> Result<(), String> {
        let Some((command, rest)) = args.split_first() else {
            return Err(USAGE.to_owned());
        };
        match command.as_str() {
            "keygen" => keygen(rest),
            "validate" => validate(rest),
            "sign" => sign(rest),
            "index-add" => index_add(rest),
            "-h" | "--help" | "help" => {
                let _ = writeln!(std::io::stdout(), "{USAGE}");
                Ok(())
            }
            other => Err(format!("unknown command `{other}`\n{USAGE}")),
        }
    }

    fn keygen(args: &[String]) -> Result<(), String> {
        if !args.is_empty() {
            return Err("keygen takes no arguments".to_owned());
        }
        let (secret, public) = generate_keypair();
        let fp = key_fingerprint(&public).map_err(|err| err.to_string())?;
        let mut out = std::io::stdout();
        let _ = writeln!(out, "secret_key: {secret}");
        let _ = writeln!(out, "public_key: {public}");
        let _ = writeln!(out, "fingerprint: {fp}");
        Ok(())
    }

    fn validate(args: &[String]) -> Result<(), String> {
        let [path] = args else {
            return Err("validate requires <theme.json>".to_owned());
        };
        let bytes = std::fs::read(path).map_err(|err| format!("cannot read `{path}`: {err}"))?;
        let manifest = parse_and_validate_theme(&bytes, false).map_err(|problems| {
            problems
                .into_iter()
                .map(|p| format!("{}: {}", p.field, p.message))
                .collect::<Vec<_>>()
                .join("\n")
        })?;
        let report = audit_theme_contrast(&manifest);
        let mut out = std::io::stdout();
        let _ = writeln!(
            out,
            "{} v{} ({}) — schema valid, sha256={}",
            manifest.name,
            manifest.version,
            manifest.id,
            sha256_hex(&bytes)
        );
        if report.passed {
            let _ = writeln!(out, "WCAG contrast audit: PASS");
            Ok(())
        } else {
            for issue in &report.issues {
                let _ = writeln!(out, "WCAG contrast issue: {}", issue.message);
            }
            Err("WCAG contrast audit failed.".to_owned())
        }
    }

    fn sign(args: &[String]) -> Result<(), String> {
        let mut theme_file: Option<PathBuf> = None;
        let mut key_file: Option<PathBuf> = None;
        let mut out_file: Option<PathBuf> = None;
        let mut i = 0;
        while i < args.len() {
            match args[i].as_str() {
                "--theme-file" => {
                    theme_file = Some(PathBuf::from(next_arg(args, &mut i, "--theme-file")?));
                }
                "--key" => {
                    key_file = Some(PathBuf::from(next_arg(args, &mut i, "--key")?));
                }
                "--out" => {
                    out_file = Some(PathBuf::from(next_arg(args, &mut i, "--out")?));
                }
                other => return Err(format!("unknown flag `{other}`")),
            }
            i += 1;
        }
        let theme_file = theme_file.ok_or_else(|| "missing --theme-file".to_owned())?;
        let key_file = key_file.ok_or_else(|| "missing --key".to_owned())?;
        let bytes = std::fs::read(&theme_file)
            .map_err(|err| format!("cannot read `{}`: {err}", theme_file.display()))?;
        let manifest = parse_and_validate_theme(&bytes, true).map_err(|problems| {
            problems
                .into_iter()
                .map(|p| format!("{}: {}", p.field, p.message))
                .collect::<Vec<_>>()
                .join("\n")
        })?;
        let secret = std::fs::read_to_string(&key_file)
            .map_err(|err| format!("cannot read `{}`: {err}", key_file.display()))?;
        let derived_pub = public_key_of(&secret).map_err(|err| err.to_string())?;
        if derived_pub != manifest.public_key.trim() {
            return Err(format!(
                "signing key public key `{derived_pub}` does not match manifest `public_key` `{}`.",
                manifest.public_key
            ));
        }
        let signature = sign_artifact(&bytes, &secret).map_err(|err| err.to_string())?;
        let sig_path = out_file.unwrap_or_else(|| default_sig_path(&theme_file));
        std::fs::write(&sig_path, format!("{signature}\n"))
            .map_err(|err| format!("cannot write `{}`: {err}", sig_path.display()))?;
        let _ = writeln!(
            std::io::stdout(),
            "signed {} -> {} (sha256={})",
            theme_file.display(),
            sig_path.display(),
            sha256_hex(&bytes)
        );
        Ok(())
    }

    fn index_add(args: &[String]) -> Result<(), String> {
        let mut index_path: Option<PathBuf> = None;
        let mut theme_file: Option<PathBuf> = None;
        let mut url: Option<String> = None;
        let mut sig_file: Option<PathBuf> = None;
        let mut index_name: Option<String> = None;
        let mut description: Option<String> = None;
        let mut i = 0;
        while i < args.len() {
            match args[i].as_str() {
                "--index" => {
                    index_path = Some(PathBuf::from(next_arg(args, &mut i, "--index")?));
                }
                "--theme-file" => {
                    theme_file = Some(PathBuf::from(next_arg(args, &mut i, "--theme-file")?));
                }
                "--url" => {
                    url = Some(next_arg(args, &mut i, "--url")?.to_owned());
                }
                "--signature" => {
                    sig_file = Some(PathBuf::from(next_arg(args, &mut i, "--signature")?));
                }
                "--name" => {
                    index_name = Some(next_arg(args, &mut i, "--name")?.to_owned());
                }
                "--description" => {
                    description = Some(next_arg(args, &mut i, "--description")?.to_owned());
                }
                other => return Err(format!("unknown flag `{other}`")),
            }
            i += 1;
        }
        let index_path = index_path.ok_or_else(|| "missing --index".to_owned())?;
        let theme_file = theme_file.ok_or_else(|| "missing --theme-file".to_owned())?;
        let url = url.ok_or_else(|| "missing --url".to_owned())?;
        let sig_path = sig_file.unwrap_or_else(|| default_sig_path(&theme_file));

        let bytes = std::fs::read(&theme_file)
            .map_err(|err| format!("cannot read `{}`: {err}", theme_file.display()))?;
        let manifest = parse_and_validate_theme(&bytes, true).map_err(|problems| {
            problems
                .into_iter()
                .map(|p| format!("{}: {}", p.field, p.message))
                .collect::<Vec<_>>()
                .join("\n")
        })?;
        let signature = std::fs::read_to_string(&sig_path)
            .map_err(|err| format!("cannot read `{}`: {err}", sig_path.display()))?
            .trim()
            .to_owned();
        verify_artifact(&bytes, &signature, &manifest.public_key)
            .map_err(|err| format!("signature verification failed: {err}"))?;

        let mut index = if index_path.exists() {
            let existing = std::fs::read(&index_path)
                .map_err(|err| format!("cannot read `{}`: {err}", index_path.display()))?;
            ThemeIndex::from_json(&existing).map_err(|err| err.to_string())?
        } else {
            ThemeIndex {
                version: INDEX_VERSION,
                name: index_name
                    .clone()
                    .unwrap_or_else(|| "planrs themes".to_owned()),
                description: description.clone().unwrap_or_default(),
                themes: Vec::new(),
            }
        };
        if let Some(name) = index_name {
            index.name = name;
        }
        if let Some(desc) = description {
            index.description = desc;
        }

        let version_entry = IndexVersion {
            version: manifest.version.clone(),
            url,
            sha256: sha256_hex(&bytes),
            size: u64::try_from(bytes.len()).unwrap_or(0),
            schema: manifest.schema.clone(),
            signature,
        };

        if let Some(existing) = index.themes.iter_mut().find(|t| t.id == manifest.id) {
            if existing.public_key != manifest.public_key {
                return Err(format!(
                    "theme `{}` in index has a different developer public_key.",
                    manifest.id
                ));
            }
            existing.name.clone_from(&manifest.name);
            existing.summary.clone_from(&manifest.summary);
            existing.publisher.clone_from(&manifest.publisher);
            existing.homepage.clone_from(&manifest.homepage);
            existing.license.clone_from(&manifest.license);
            existing.icon.clone_from(&manifest.icon);
            existing.schemes = manifest.schemes;
            existing.tags.clone_from(&manifest.tags);
            existing.preview = Some(manifest.preview());
            if let Some(ver) = existing
                .versions
                .iter_mut()
                .find(|v| v.version == version_entry.version)
            {
                *ver = version_entry;
            } else {
                existing.versions.push(version_entry);
            }
        } else {
            index.themes.push(IndexTheme {
                id: manifest.id.clone(),
                name: manifest.name.clone(),
                summary: manifest.summary.clone(),
                publisher: manifest.publisher.clone(),
                homepage: manifest.homepage.clone(),
                license: manifest.license.clone(),
                public_key: manifest.public_key.clone(),
                icon: manifest.icon.clone(),
                schemes: manifest.schemes,
                tags: manifest.tags.clone(),
                preview: Some(manifest.preview()),
                versions: vec![version_entry],
            });
        }

        if let Some(parent) = index_path.parent()
            && !parent.as_os_str().is_empty()
        {
            std::fs::create_dir_all(parent)
                .map_err(|err| format!("cannot create `{}`: {err}", parent.display()))?;
        }
        std::fs::write(&index_path, index.to_json())
            .map_err(|err| format!("cannot write `{}`: {err}", index_path.display()))?;
        let _ = writeln!(
            std::io::stdout(),
            "indexed {} v{} in {}",
            manifest.id,
            manifest.version,
            index_path.display()
        );
        Ok(())
    }

    fn next_arg<'a>(args: &'a [String], i: &mut usize, flag: &str) -> Result<&'a str, String> {
        *i += 1;
        args.get(*i)
            .map(String::as_str)
            .ok_or_else(|| format!("missing value for {flag}"))
    }

    fn default_sig_path(theme_file: &Path) -> PathBuf {
        let mut os = theme_file.as_os_str().to_os_string();
        os.push(".sig");
        PathBuf::from(os)
    }
}
