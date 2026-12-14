use sha2::{Digest, Sha256};
pub fn local_credential_verifier(password: &str, salt: &str) -> String {
    let mut digest = Sha256::digest(format!("{salt}:{password}").as_bytes()).to_vec();
    for _ in 0..20_000 {
        digest = Sha256::digest(&digest).to_vec();
    }
    hex(&digest)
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

pub fn verify_local_credential(password: &str, salt: &str, verifier: &str) -> bool {
    local_credential_verifier(password, salt) == verifier
}
