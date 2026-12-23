use sha2::{Digest, Sha256};

const LOCAL_BCRYPT_COST: u32 = if cfg!(test) { 4 } else { 10 };

pub fn local_credential_verifier(password: &str, salt: &str) -> String {
    let salt_digest = Sha256::digest(salt.as_bytes());
    let salt_bytes: [u8; 16] = std::array::from_fn(|index| salt_digest[index]);
    bcrypt::hash_with_salt(password, LOCAL_BCRYPT_COST, salt_bytes)
        .map_or_default(|parts| parts.format_for_version(bcrypt::Version::TwoB))
}
pub fn sha256_hex(input: &[u8]) -> String {
    hex(&Sha256::digest(input))
}

fn hex(bytes: &[u8]) -> String {
    use std::fmt::Write as _;
    bytes.iter().fold(
        String::with_capacity(bytes.len() * 2),
        |mut output, byte| {
            let _ = write!(output, "{byte:02x}");
            output
        },
    )
}

fn constant_time_eq(left: &[u8], right: &[u8]) -> bool {
    if left.len() != right.len() {
        return false;
    }
    left.iter()
        .zip(right.iter())
        .fold(0_u8, |diff, (a, b)| diff | (a ^ b))
        == 0
}

pub fn verify_local_credential(password: &str, salt: &str, verifier: &str) -> bool {
    let expected = local_credential_verifier(password, salt);
    !expected.is_empty() && constant_time_eq(expected.as_bytes(), verifier.as_bytes())
}
