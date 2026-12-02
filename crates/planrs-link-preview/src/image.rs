//! What an image is, by its own bytes (`FR-UNFURL-030`).

/// The media type of a PNG, JPEG, GIF, or WebP image, read from its first
/// bytes as the WHATWG MIME Sniffing standard matches them; `None` for
/// anything else (`FR-UNFURL-030`). What the server that sent it claims is
/// not asked.
pub fn sniff_image_media_type(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Some("image/png");
    }
    if bytes.starts_with(b"\xff\xd8\xff") {
        return Some("image/jpeg");
    }
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        return Some("image/gif");
    }
    // `RIFF`, a four-byte length, then `WEBPVP`.
    if bytes.len() >= 14 && bytes.starts_with(b"RIFF") && bytes[8..14] == *b"WEBPVP" {
        return Some("image/webp");
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    // FR-UNFURL-030
    #[test]
    fn png_jpeg_gif_and_webp_are_known_by_their_bytes() {
        assert_eq!(
            sniff_image_media_type(b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR"),
            Some("image/png")
        );
        assert_eq!(
            sniff_image_media_type(b"\xff\xd8\xff\xe0\0\x10JFIF"),
            Some("image/jpeg")
        );
        assert_eq!(sniff_image_media_type(b"GIF87a\x01\0"), Some("image/gif"));
        assert_eq!(sniff_image_media_type(b"GIF89a\x01\0"), Some("image/gif"));
        assert_eq!(
            sniff_image_media_type(b"RIFF\x24\0\0\0WEBPVP8 \x18\0\0\0"),
            Some("image/webp")
        );
        assert_eq!(
            sniff_image_media_type(b"RIFF\x24\0\0\0WEBPVP8L"),
            Some("image/webp")
        );
    }

    // FR-UNFURL-030
    #[test]
    fn other_bytes_are_not_kept_as_images() {
        for bytes in [
            &b""[..],
            b"\x89PNG",
            b"\xff\xd8",
            b"GIF88a",
            b"RIFF\x24\0\0\0WAVEfmt ",
            b"RIFF\x24\0\0\0WEBP",
            b"<svg xmlns=\"http://www.w3.org/2000/svg\"/>",
            b"<!DOCTYPE html><html>",
            b"\0\0\0\x1cftypavif",
            b"BM\x36\0\0\0",
            b"\0\0\x01\0\x01\0",
        ] {
            assert_eq!(sniff_image_media_type(bytes), None, "{bytes:?}");
        }
    }
}
