use sha2::{Digest, Sha256};

/// Device-local credential verifier for cached offline sign-in. This is not
/// the server password hash; the API still verifies the real bcrypt hash when
/// a session is created or refreshed.
pub fn local_credential_verifier(password: &str, salt: &str) -> String {
    let mut digest = Sha256::digest(format!("{salt}:{password}").as_bytes()).to_vec();
    for _ in 0..20_000 {
        digest = Sha256::digest(&digest).to_vec();
    }
    hex(&digest)
}

/// The SHA-256 digest of `input` as lowercase hex. Bearer credentials (session
/// tokens, invitation codes) are stored in this form, never as issued, so a
/// copy of the store cannot be replayed. They are long random strings, which
/// is why a plain digest is enough for them and would not be for a password.
pub fn sha256_hex(input: &[u8]) -> String {
    hex(&Sha256::digest(input))
}

fn hex(bytes: &[u8]) -> String {
    use std::fmt::Write as _;
    bytes.iter().fold(
        String::with_capacity(bytes.len() * 2),
        |mut output, byte| {
            // Writing to a `String` cannot fail.
            let _ = write!(output, "{byte:02x}");
            output
        },
    )
}

pub fn verify_local_credential(password: &str, salt: &str, verifier: &str) -> bool {
    local_credential_verifier(password, salt) == verifier
}
