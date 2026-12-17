use std::io;
use std::path::Path;
use tokio::fs::File;
use tokio::io::{AsyncReadExt, AsyncSeekExt, SeekFrom};
use url::{Host, Url};

pub(crate) const PLANRS_APK_BLOCK_ID: u32 = 0x504C_4E52;
const APK_SIG_BLOCK_MAGIC: &[u8; 16] = b"APK Sig Block 42";
const EOCD_MAGIC: u32 = 0x0605_4B50;
const EOCD_MIN_LEN: usize = 22;
const MAX_EOCD_SCAN: u64 = 22 + 65_535;
const MAX_SIGNING_BLOCK_BYTES: u64 = 16 * 1024 * 1024;
const MAX_ORIGIN_BYTES: usize = 256;
const INJECTED_PAIR_TOTAL_BYTES: usize = 4096;
const INJECTED_PAYLOAD_BYTES: usize = INJECTED_PAIR_TOTAL_BYTES - 12;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum ApkInjectError {
    InvalidOrigin,
    NotSignedApk,
    Io(String),
}

impl std::fmt::Display for ApkInjectError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::InvalidOrigin => f.write_str("Invalid server origin"),
            Self::NotSignedApk => f.write_str("APK is missing a valid v2/v3 signing block"),
            Self::Io(message) => f.write_str(message),
        }
    }
}

impl From<io::Error> for ApkInjectError {
    fn from(value: io::Error) -> Self {
        Self::Io(value.to_string())
    }
}

pub(crate) fn validate_android_origin(raw: &str) -> Result<String, ApkInjectError> {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty() || trimmed.len() > MAX_ORIGIN_BYTES {
        return Err(ApkInjectError::InvalidOrigin);
    }
    if trimmed.chars().any(char::is_control) {
        return Err(ApkInjectError::InvalidOrigin);
    }
    let parsed = Url::parse(trimmed).map_err(|_| ApkInjectError::InvalidOrigin)?;
    if parsed.scheme() != "https" {
        return Err(ApkInjectError::InvalidOrigin);
    }
    if !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return Err(ApkInjectError::InvalidOrigin);
    }
    if parsed.path() != "/" && !parsed.path().is_empty() {
        return Err(ApkInjectError::InvalidOrigin);
    }
    let Some(host) = parsed.host() else {
        return Err(ApkInjectError::InvalidOrigin);
    };
    if matches!(host, Host::Domain(domain) if domain.is_empty()) {
        return Err(ApkInjectError::InvalidOrigin);
    }
    let normalized = match parsed.port() {
        Some(port) => format!("https://{host}:{port}"),
        None => format!("https://{host}"),
    };
    if normalized.len() > MAX_ORIGIN_BYTES {
        return Err(ApkInjectError::InvalidOrigin);
    }
    Ok(normalized)
}

#[derive(Debug, Clone)]
pub(crate) struct ApkInjectionPlan {
    pub(crate) signing_block_offset: u64,
    pub(crate) old_cd_offset: u64,
    pub(crate) eocd_offset: u64,
    pub(crate) new_signing_block: Vec<u8>,
    pub(crate) patched_eocd: Vec<u8>,
    pub(crate) total_size: u64,
}

fn find_eocd(tail: &[u8]) -> Option<usize> {
    if tail.len() < EOCD_MIN_LEN {
        return None;
    }
    let max_start = tail.len() - EOCD_MIN_LEN;
    for pos in (0..=max_start).rev() {
        let sig = u32::from_le_bytes([tail[pos], tail[pos + 1], tail[pos + 2], tail[pos + 3]]);
        if sig != EOCD_MAGIC {
            continue;
        }
        let comment_len = usize::from(u16::from_le_bytes([tail[pos + 20], tail[pos + 21]]));
        if pos + EOCD_MIN_LEN + comment_len == tail.len() {
            return Some(pos);
        }
    }
    None
}

fn build_origin_pair(origin: &str) -> Result<Vec<u8>, ApkInjectError> {
    let json = serde_json::json!({ "origin": origin }).to_string();
    let json_bytes = json.as_bytes();
    if json_bytes.len() > INJECTED_PAYLOAD_BYTES {
        return Err(ApkInjectError::InvalidOrigin);
    }
    let mut pair = Vec::with_capacity(INJECTED_PAIR_TOTAL_BYTES);
    let pair_len =
        u64::try_from(4 + INJECTED_PAYLOAD_BYTES).map_err(|_| ApkInjectError::InvalidOrigin)?;
    pair.extend_from_slice(&pair_len.to_le_bytes());
    pair.extend_from_slice(&PLANRS_APK_BLOCK_ID.to_le_bytes());
    pair.extend_from_slice(json_bytes);
    pair.resize(INJECTED_PAIR_TOTAL_BYTES, b' ');
    Ok(pair)
}

fn strip_existing_planrs_pairs(pairs_bytes: &[u8]) -> Result<Vec<u8>, ApkInjectError> {
    let mut kept = Vec::with_capacity(pairs_bytes.len());
    let mut cursor = 0usize;
    while cursor < pairs_bytes.len() {
        if cursor + 12 > pairs_bytes.len() {
            return Err(ApkInjectError::NotSignedApk);
        }
        let pair_len = u64::from_le_bytes(
            pairs_bytes[cursor..cursor + 8]
                .try_into()
                .map_err(|_| ApkInjectError::NotSignedApk)?,
        );
        let pair_len_usize = usize::try_from(pair_len).map_err(|_| ApkInjectError::NotSignedApk)?;
        if pair_len_usize < 4 || cursor + 8 + pair_len_usize > pairs_bytes.len() {
            return Err(ApkInjectError::NotSignedApk);
        }
        let id = u32::from_le_bytes(
            pairs_bytes[cursor + 8..cursor + 12]
                .try_into()
                .map_err(|_| ApkInjectError::NotSignedApk)?,
        );
        let end = cursor + 8 + pair_len_usize;
        if id != PLANRS_APK_BLOCK_ID {
            kept.extend_from_slice(&pairs_bytes[cursor..end]);
        }
        cursor = end;
    }
    Ok(kept)
}

pub(crate) async fn plan_apk_origin_injection(
    path: &Path,
    origin: &str,
) -> Result<ApkInjectionPlan, ApkInjectError> {
    let normalized = validate_android_origin(origin)?;
    let mut file = File::open(path).await?;
    let file_len = file.metadata().await?.len();
    if file_len < u64::try_from(EOCD_MIN_LEN).unwrap_or(22) {
        return Err(ApkInjectError::NotSignedApk);
    }

    let tail_len = file_len.min(MAX_EOCD_SCAN);
    let tail_start = file_len - tail_len;
    file.seek(SeekFrom::Start(tail_start)).await?;
    let tail_cap = usize::try_from(tail_len).map_err(|_| ApkInjectError::NotSignedApk)?;
    let mut tail = vec![0u8; tail_cap];
    file.read_exact(&mut tail).await?;

    let eocd_rel = find_eocd(&tail).ok_or(ApkInjectError::NotSignedApk)?;
    let eocd_offset =
        tail_start + u64::try_from(eocd_rel).map_err(|_| ApkInjectError::NotSignedApk)?;
    let eocd = &tail[eocd_rel..];

    let cd_size = u64::from(u32::from_le_bytes([eocd[12], eocd[13], eocd[14], eocd[15]]));
    let cd_offset = u64::from(u32::from_le_bytes([eocd[16], eocd[17], eocd[18], eocd[19]]));
    if cd_offset.checked_add(cd_size) != Some(eocd_offset) || cd_offset < 32 {
        return Err(ApkInjectError::NotSignedApk);
    }

    file.seek(SeekFrom::Start(cd_offset - 24)).await?;
    let mut footer = [0u8; 24];
    file.read_exact(&mut footer).await?;
    if &footer[8..24] != APK_SIG_BLOCK_MAGIC {
        return Err(ApkInjectError::NotSignedApk);
    }
    let block_size = u64::from_le_bytes([
        footer[0], footer[1], footer[2], footer[3], footer[4], footer[5], footer[6], footer[7],
    ]);
    if !(24..=MAX_SIGNING_BLOCK_BYTES).contains(&block_size) {
        return Err(ApkInjectError::NotSignedApk);
    }
    let total_old_block = block_size
        .checked_add(8)
        .ok_or(ApkInjectError::NotSignedApk)?;
    let signing_block_offset = cd_offset
        .checked_sub(total_old_block)
        .ok_or(ApkInjectError::NotSignedApk)?;

    file.seek(SeekFrom::Start(signing_block_offset)).await?;
    let old_block_len =
        usize::try_from(total_old_block).map_err(|_| ApkInjectError::NotSignedApk)?;
    let mut old_block = vec![0u8; old_block_len];
    file.read_exact(&mut old_block).await?;

    let header_size = u64::from_le_bytes(
        old_block[0..8]
            .try_into()
            .map_err(|_| ApkInjectError::NotSignedApk)?,
    );
    if header_size != block_size {
        return Err(ApkInjectError::NotSignedApk);
    }

    let kept_pairs = strip_existing_planrs_pairs(&old_block[8..old_block_len - 24])?;
    let injected_pair = build_origin_pair(&normalized)?;

    let new_block_size = u64::try_from(kept_pairs.len() + injected_pair.len() + 24)
        .map_err(|_| ApkInjectError::NotSignedApk)?;
    let new_total_block_len =
        usize::try_from(new_block_size + 8).map_err(|_| ApkInjectError::NotSignedApk)?;
    let mut new_signing_block = Vec::with_capacity(new_total_block_len);
    new_signing_block.extend_from_slice(&new_block_size.to_le_bytes());
    new_signing_block.extend_from_slice(&kept_pairs);
    new_signing_block.extend_from_slice(&injected_pair);
    new_signing_block.extend_from_slice(&new_block_size.to_le_bytes());
    new_signing_block.extend_from_slice(APK_SIG_BLOCK_MAGIC);

    let new_cd_offset_u64 = signing_block_offset
        .checked_add(
            u64::try_from(new_signing_block.len()).map_err(|_| ApkInjectError::NotSignedApk)?,
        )
        .ok_or(ApkInjectError::NotSignedApk)?;
    let new_cd_offset =
        u32::try_from(new_cd_offset_u64).map_err(|_| ApkInjectError::NotSignedApk)?;

    let mut patched_eocd = eocd.to_vec();
    patched_eocd[16..20].copy_from_slice(&new_cd_offset.to_le_bytes());

    let total_size = new_cd_offset_u64
        .checked_add(cd_size)
        .and_then(|v| v.checked_add(u64::try_from(patched_eocd.len()).ok()?))
        .ok_or(ApkInjectError::NotSignedApk)?;

    Ok(ApkInjectionPlan {
        signing_block_offset,
        old_cd_offset: cd_offset,
        eocd_offset,
        new_signing_block,
        patched_eocd,
        total_size,
    })
}

#[cfg(test)]
pub(crate) fn extract_origin_from_apk_bytes(bytes: &[u8]) -> Option<String> {
    let eocd_rel = find_eocd(bytes)?;
    let eocd = &bytes[eocd_rel..];
    let cd_offset =
        usize::try_from(u32::from_le_bytes([eocd[16], eocd[17], eocd[18], eocd[19]])).ok()?;
    if cd_offset < 32 || cd_offset > bytes.len() {
        return None;
    }
    if &bytes[cd_offset - 16..cd_offset] != APK_SIG_BLOCK_MAGIC {
        return None;
    }
    let block_size = usize::try_from(u64::from_le_bytes(
        bytes[cd_offset - 24..cd_offset - 16].try_into().ok()?,
    ))
    .ok()?;
    let block_start = cd_offset.checked_sub(block_size + 8)?;
    let mut cursor = block_start + 8;
    let pairs_end = cd_offset - 24;
    while cursor + 12 <= pairs_end {
        let pair_len = usize::try_from(u64::from_le_bytes(
            bytes[cursor..cursor + 8].try_into().ok()?,
        ))
        .ok()?;
        let id = u32::from_le_bytes(bytes[cursor + 8..cursor + 12].try_into().ok()?);
        let value_start = cursor + 12;
        let value_end = cursor + 8 + pair_len;
        if value_end > pairs_end {
            return None;
        }
        if id == PLANRS_APK_BLOCK_ID {
            let text = std::str::from_utf8(&bytes[value_start..value_end]).ok()?;
            let parsed: serde_json::Value = serde_json::from_str(text.trim()).ok()?;
            return parsed.get("origin")?.as_str().map(ToOwned::to_owned);
        }
        cursor = value_end;
    }
    None
}
