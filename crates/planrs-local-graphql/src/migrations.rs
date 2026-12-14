use std::{collections::BTreeMap, fmt::Write as _};

use gluesql::prelude::{Glue, MemoryStorage, Payload, Value};
use sha2::{Digest, Sha256};

#[derive(Clone, Copy, Debug)]
pub(crate) struct Migration {
    pub(crate) version: i64,
    pub(crate) description: &'static str,
    pub(crate) sql: &'static str,
}

include!(concat!(env!("OUT_DIR"), "/migrations.rs"));

const MIGRATIONS_TABLE: &str = "_migrations";
const CREATE_MIGRATIONS_TABLE: &str = "\
CREATE TABLE IF NOT EXISTS _migrations (
    version INT PRIMARY KEY,
    description TEXT,
    checksum TEXT
)";

pub(crate) fn migrate(glue: &mut Glue<MemoryStorage>) -> Result<(), String> {
    apply_migrations(glue, MIGRATIONS)
}

pub(crate) fn apply_migrations(
    glue: &mut Glue<MemoryStorage>,
    migrations: &[Migration],
) -> Result<(), String> {
    for pair in migrations.windows(2) {
        if pair[0].version >= pair[1].version {
            return Err(format!(
                "migrations must be strictly ordered by version ({} followed by {})",
                pair[0].version, pair[1].version
            ));
        }
    }

    let has_table = glue.storage.items.contains_key(MIGRATIONS_TABLE);
    let applied = if has_table {
        read_applied_migrations(glue)?
    } else {
        BTreeMap::new()
    };

    let by_version: BTreeMap<i64, &Migration> = migrations
        .iter()
        .map(|migration| (migration.version, migration))
        .collect();

    for (&version, recorded_checksum) in &applied {
        let Some(&migration) = by_version.get(&version) else {
            return Err(format!(
                "applied migration {version} is missing from known migrations"
            ));
        };
        let expected = checksum(migration.sql);
        if *recorded_checksum != expected {
            return Err(format!(
                "migration {version}_{} checksum mismatch",
                migration.description
            ));
        }
    }

    let latest_applied = applied.keys().next_back().copied();
    let mut pending = Vec::new();
    for migration in migrations {
        if applied.contains_key(&migration.version) {
            continue;
        }
        if let Some(latest) = latest_applied
            && migration.version < latest
        {
            return Err(format!(
                "pending migration {}_{} is older than latest applied migration {latest}",
                migration.version, migration.description
            ));
        }
        pending.push(*migration);
    }

    if has_table && pending.is_empty() {
        return Ok(());
    }

    let mut staged = Glue::new(glue.storage.clone());
    if !has_table {
        staged
            .execute(CREATE_MIGRATIONS_TABLE)
            .map_err(|error| format!("failed to create {MIGRATIONS_TABLE} table: {error}"))?;
    }
    for migration in pending {
        staged.execute(migration.sql).map_err(|error| {
            format!(
                "migration {}_{} failed: {error}",
                migration.version, migration.description
            )
        })?;
        staged
            .execute_with_params(
                "INSERT INTO _migrations (version, description, checksum) VALUES ($1, $2, $3)",
                gluesql::params![
                    migration.version,
                    migration.description,
                    checksum(migration.sql)
                ],
            )
            .map_err(|error| {
                format!(
                    "failed to record migration {}_{}: {error}",
                    migration.version, migration.description
                )
            })?;
    }
    glue.storage = staged.storage;
    Ok(())
}

fn read_applied_migrations(
    glue: &mut Glue<MemoryStorage>,
) -> Result<BTreeMap<i64, String>, String> {
    let payloads = glue
        .execute("SELECT version, checksum FROM _migrations ORDER BY version ASC")
        .map_err(|error| format!("failed to read {MIGRATIONS_TABLE}: {error}"))?;
    let mut applied = BTreeMap::new();
    for payload in payloads {
        if let Payload::Select { rows, .. } = payload {
            for row in rows {
                let Some(Value::I64(version)) = row.first() else {
                    return Err(format!("corrupt version in {MIGRATIONS_TABLE}"));
                };
                let Some(Value::Str(recorded_checksum)) = row.get(1) else {
                    return Err(format!(
                        "corrupt checksum for migration {version} in {MIGRATIONS_TABLE}"
                    ));
                };
                applied.insert(*version, recorded_checksum.clone());
            }
        }
    }
    Ok(applied)
}

fn checksum(sql: &str) -> String {
    let mut hasher = Sha256::new();
    for line in sql.split('\n') {
        hasher.update(line.strip_suffix('\r').unwrap_or(line).as_bytes());
        hasher.update(b"\n");
    }
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(digest.len() * 2);
    for byte in digest {
        let _ = write!(hex, "{byte:02x}");
    }
    hex
}
