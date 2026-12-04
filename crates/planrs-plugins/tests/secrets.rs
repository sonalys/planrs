//! Secret settings: encrypted for one installation and one setting, and kept
//! out of logs and failures (FR-PLUGIN-032, FR-PLUGIN-034).

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    reason = "test helpers fail the test on an unexpected value"
)]

use planrs_plugins::redact;
use planrs_plugins::secrets::{SecretError, SecretKey};

const KEY: &str = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=";

// FR-PLUGIN-032
#[test]
fn a_secret_decrypts_only_for_its_installation_and_setting() {
    let key = SecretKey::from_base64(KEY).unwrap();
    let sealed = key.encrypt("installation-1", "api_key", "s3cret").unwrap();
    assert_eq!(sealed.nonce.len(), 24);
    assert!(
        !sealed
            .ciphertext
            .windows(6)
            .any(|window| window == b"s3cret")
    );
    assert_eq!(
        key.decrypt("installation-1", "api_key", &sealed).unwrap(),
        "s3cret"
    );
    // A new nonce every time.
    assert_ne!(
        key.encrypt("installation-1", "api_key", "s3cret").unwrap(),
        sealed
    );

    assert_eq!(
        key.decrypt("installation-2", "api_key", &sealed),
        Err(SecretError::Decrypt)
    );
    assert_eq!(
        key.decrypt("installation-1", "token", &sealed),
        Err(SecretError::Decrypt)
    );
    let other = SecretKey::from_base64(&SecretKey::generate_base64()).unwrap();
    assert_eq!(
        other.decrypt("installation-1", "api_key", &sealed),
        Err(SecretError::Decrypt)
    );
    let mut changed = sealed;
    changed.ciphertext[0] ^= 1;
    assert_eq!(
        key.decrypt("installation-1", "api_key", &changed),
        Err(SecretError::Decrypt)
    );
}

// FR-PLUGIN-032
#[test]
fn only_a_32_byte_key_is_accepted_and_none_is_ever_shown() {
    assert_eq!(
        SecretKey::from_base64("AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHg==").unwrap_err(),
        SecretError::Key
    );
    assert_eq!(
        SecretKey::from_base64("not base64").unwrap_err(),
        SecretError::Key
    );
    let key = SecretKey::from_base64(&format!(" {KEY}\n")).unwrap();
    assert_eq!(format!("{key:?}"), "SecretKey(..)");
    let sealed = key.encrypt("i", "k", "value").unwrap();
    assert!(!format!("{sealed:?}").contains("value"));
}

// FR-PLUGIN-034
#[test]
fn secrets_of_four_characters_or_more_are_replaced() {
    let secrets = [
        "abcd1234".to_owned(),
        "abc".to_owned(),
        "abcd1234-long".to_owned(),
    ];
    assert_eq!(
        redact("key=abcd1234-long and abcd1234, abc", &secrets),
        "key=[secret] and [secret], abc"
    );
    assert_eq!(redact("nothing here", &secrets), "nothing here");
}

// FR-PLUGIN-032, FR-INSTALL-028: the installer writes the key as 64
// hexadecimal digits; base64 is read too, and both name the same key.
#[test]
fn a_key_is_read_as_hexadecimal_or_base64() {
    let hex = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f";
    let base64 = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=";
    let sealed = SecretKey::parse(hex)
        .unwrap()
        .encrypt("installation-1", "token", "value")
        .unwrap();
    assert_eq!(
        SecretKey::parse(base64)
            .unwrap()
            .decrypt("installation-1", "token", &sealed)
            .unwrap(),
        "value"
    );
    assert!(SecretKey::parse(&hex[..62]).is_err());
    assert!(
        SecretKey::parse("zz02030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f").is_err()
    );
}
