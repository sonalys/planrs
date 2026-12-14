use std::{
    env,
    error::Error,
    fmt::Write as _,
    fs,
    io::{self, Write as _},
    path::PathBuf,
};

fn main() -> Result<(), Box<dyn Error>> {
    let manifest_dir =
        PathBuf::from(env::var_os("CARGO_MANIFEST_DIR").ok_or("CARGO_MANIFEST_DIR is not set")?);
    let out_dir = PathBuf::from(env::var_os("OUT_DIR").ok_or("OUT_DIR is not set")?);
    let migrations_dir = manifest_dir.join("migrations");

    let mut stdout = io::stdout().lock();
    writeln!(stdout, "cargo::rerun-if-changed=migrations")?;

    let mut entries = Vec::new();
    for entry in fs::read_dir(&migrations_dir)? {
        let entry = entry?;
        if !entry.file_type()?.is_file() {
            continue;
        }
        let path = entry.path();
        if path.extension().and_then(|ext| ext.to_str()) != Some("sql") {
            continue;
        }
        let file_name = entry
            .file_name()
            .into_string()
            .map_err(|_| format!("migration filename is not valid UTF-8: {}", path.display()))?;
        writeln!(stdout, "cargo::rerun-if-changed=migrations/{file_name}")?;

        let (version, description) = parse_migration_filename(&file_name)?;
        let contents = fs::read_to_string(&path)?;
        if contents.trim().is_empty() {
            return Err(format!("migration file is empty: migrations/{file_name}").into());
        }
        entries.push((version, description, file_name));
    }

    if entries.is_empty() {
        return Err("no .sql files found in migrations/".into());
    }

    entries.sort_by(|left, right| left.0.cmp(&right.0).then_with(|| left.2.cmp(&right.2)));
    for pair in entries.windows(2) {
        if pair[0].0 == pair[1].0 {
            return Err(format!(
                "duplicate migration version {}: {} and {}",
                pair[0].0, pair[0].2, pair[1].2
            )
            .into());
        }
    }

    let mut generated = String::from("pub(crate) const MIGRATIONS: &[Migration] = &[\n");
    for (version, description, file_name) in entries {
        let relative = format!("/migrations/{file_name}");
        let formatted_version = format_int_literal(version);
        writeln!(
            generated,
            "    Migration {{\n        version: {formatted_version}_i64,\n        description: {description:?},\n        sql: include_str!(concat!(env!(\"CARGO_MANIFEST_DIR\"), {relative:?})),\n    }},"
        )?;
    }
    generated.push_str("];\n");

    fs::write(out_dir.join("migrations.rs"), generated)?;
    Ok(())
}

fn format_int_literal(value: i64) -> String {
    let digits = value.to_string();
    let len = digits.len();
    let mut out = String::with_capacity(len + len / 3);
    for (index, ch) in digits.chars().enumerate() {
        if index > 0 && (len - index).is_multiple_of(3) {
            out.push('_');
        }
        out.push(ch);
    }
    out
}

fn parse_migration_filename(file_name: &str) -> Result<(i64, String), Box<dyn Error>> {
    let stem = file_name
        .strip_suffix(".sql")
        .ok_or_else(|| format!("expected .sql extension: {file_name}"))?;
    let (version_str, description) = stem.split_once('_').ok_or_else(|| {
        format!("migration filename must follow <version>_<description>.sql: {file_name}")
    })?;
    if version_str.is_empty() || !version_str.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(format!("invalid migration version prefix in {file_name}").into());
    }
    let version: i64 = version_str
        .parse()
        .map_err(|error| format!("invalid migration version in {file_name}: {error}"))?;
    if version <= 0 {
        return Err(format!("migration version must be positive in {file_name}").into());
    }
    if description.is_empty() {
        return Err(format!("migration description must not be empty in {file_name}").into());
    }
    Ok((version, description.to_string()))
}
