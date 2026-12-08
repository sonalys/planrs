//! Which addresses may be connected to (`FR-UNFURL-011`, `FR-PLUGIN-041`).

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

/// Whether `address` is a public address: not unspecified, loopback,
/// private, carrier-grade NAT, link-local, unique local, multicast,
/// broadcast, documentation, benchmarking, reserved, an IETF protocol
/// assignment, a 6to4 relay or prefix, or an IPv4-mapped or NAT64 address of
/// any of these (`FR-UNFURL-011`).
pub fn is_public_address(address: IpAddr) -> bool {
    match address {
        IpAddr::V4(address) => is_public_v4(address),
        IpAddr::V6(address) => is_public_v6(address),
    }
}

/// Whether `address` is in `prefix/length`.
fn in_v4(address: Ipv4Addr, prefix: [u8; 4], length: u32) -> bool {
    let mask = u32::MAX.checked_shl(32 - length).unwrap_or(0);
    u32::from(address) & mask == u32::from(Ipv4Addr::from(prefix)) & mask
}

/// Whether `address` is in `prefix/length`.
fn in_v6(address: Ipv6Addr, prefix: [u16; 8], length: u32) -> bool {
    let mask = u128::MAX.checked_shl(128 - length).unwrap_or(0);
    u128::from(address) & mask == u128::from(Ipv6Addr::from(prefix)) & mask
}

/// IPv4 ranges that are not the public internet (IANA special-purpose
/// registry).
const NON_PUBLIC_V4: [([u8; 4], u32); 15] = [
    // "This network", including the unspecified address.
    ([0, 0, 0, 0], 8),
    // Private.
    ([10, 0, 0, 0], 8),
    // Carrier-grade NAT.
    ([100, 64, 0, 0], 10),
    // Loopback.
    ([127, 0, 0, 0], 8),
    // Link-local.
    ([169, 254, 0, 0], 16),
    // Private.
    ([172, 16, 0, 0], 12),
    // IETF protocol assignments.
    ([192, 0, 0, 0], 24),
    // Documentation (TEST-NET-1).
    ([192, 0, 2, 0], 24),
    // 6to4 relay anycast.
    ([192, 88, 99, 0], 24),
    // Private.
    ([192, 168, 0, 0], 16),
    // Benchmarking.
    ([198, 18, 0, 0], 15),
    // Documentation (TEST-NET-2).
    ([198, 51, 100, 0], 24),
    // Documentation (TEST-NET-3).
    ([203, 0, 113, 0], 24),
    // Multicast.
    ([224, 0, 0, 0], 4),
    // Reserved, including the broadcast address.
    ([240, 0, 0, 0], 4),
];

fn is_public_v4(address: Ipv4Addr) -> bool {
    !NON_PUBLIC_V4
        .iter()
        .any(|&(prefix, length)| in_v4(address, prefix, length))
}

/// Ranges inside global unicast (`2000::/3`) that are not the public
/// internet.
const NON_PUBLIC_GLOBAL_V6: [([u16; 8], u32); 4] = [
    // IETF protocol assignments, including Teredo.
    ([0x2001, 0, 0, 0, 0, 0, 0, 0], 23),
    // Documentation.
    ([0x2001, 0x0db8, 0, 0, 0, 0, 0, 0], 32),
    // 6to4.
    ([0x2002, 0, 0, 0, 0, 0, 0, 0], 16),
    // Documentation.
    ([0x3fff, 0, 0, 0, 0, 0, 0, 0], 20),
];

fn is_public_v6(address: Ipv6Addr) -> bool {
    // An IPv4 address in an IPv6 one reaches that IPv4 address.
    if let Some(mapped) = address.to_ipv4_mapped() {
        return is_public_v4(mapped);
    }
    // The NAT64 well-known prefix (`64:ff9b::/96`).
    if in_v6(address, [0x64, 0xff9b, 0, 0, 0, 0, 0, 0], 96) {
        let [.., high, low] = address.segments();
        let [a, b] = high.to_be_bytes();
        let [c, d] = low.to_be_bytes();
        return is_public_v4(Ipv4Addr::new(a, b, c, d));
    }
    // Everything outside global unicast is not public: unspecified,
    // loopback, IPv4-compatible and other reserved addresses, local-use
    // NAT64 (`64:ff9b:1::/48`), discard-only, unique local, link-local,
    // site-local, and multicast.
    if !in_v6(address, [0x2000, 0, 0, 0, 0, 0, 0, 0], 3) {
        return false;
    }
    !NON_PUBLIC_GLOBAL_V6
        .iter()
        .any(|&(prefix, length)| in_v6(address, prefix, length))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn public(address: &str) -> bool {
        is_public_address(address.parse().unwrap())
    }

    // FR-UNFURL-011
    #[test]
    fn public_unicast_addresses_are_public() {
        for address in [
            "1.1.1.1",
            "8.8.8.8",
            "93.184.215.14",
            "100.63.255.255",
            "100.128.0.0",
            "172.15.255.255",
            "172.32.0.0",
            "192.0.1.1",
            "192.88.98.1",
            "198.17.255.255",
            "198.20.0.0",
            "223.255.255.255",
            "2606:4700:4700::1111",
            "2a00:1450:4001:82a::200e",
            "2001:200::1",
            "::ffff:8.8.8.8",
            "64:ff9b::808:808",
        ] {
            assert!(public(address), "{address}");
        }
    }

    // FR-UNFURL-011
    #[test]
    fn special_purpose_addresses_are_not_public() {
        for address in [
            // Unspecified, "this network", loopback.
            "0.0.0.0",
            "0.1.2.3",
            "127.0.0.1",
            "127.255.255.254",
            // Private.
            "10.0.0.1",
            "172.16.0.1",
            "172.31.255.255",
            "192.168.1.1",
            // Carrier-grade NAT.
            "100.64.0.1",
            "100.127.255.255",
            // Link-local, including cloud metadata services.
            "169.254.169.254",
            // IETF protocol assignments, documentation, 6to4 relay.
            "192.0.0.8",
            "192.0.2.1",
            "198.51.100.7",
            "203.0.113.9",
            "192.88.99.1",
            // Benchmarking.
            "198.18.0.1",
            "198.19.255.255",
            // Multicast, reserved, broadcast.
            "224.0.0.1",
            "239.255.255.250",
            "240.0.0.1",
            "255.255.255.255",
            // IPv6 unspecified, loopback, IPv4-compatible.
            "::",
            "::1",
            "::127.0.0.1",
            "::8.8.8.8",
            // Unique local, link-local, site-local, multicast.
            "fc00::1",
            "fd12:3456:789a::1",
            "fe80::1",
            "febf::1",
            "fec0::1",
            "ff02::1",
            // Discard-only, IETF protocol assignments, Teredo,
            // documentation, 6to4, outside global unicast.
            "100::1",
            "2001::1",
            "2001:0:4136:e378:8000:63bf:3fff:fdd2",
            "2001:1ff::1",
            "2001:db8::1",
            "3fff::1",
            "2002:c0a8:101::1",
            "4000::1",
            "5f00::1",
            // IPv4-mapped and NAT64 forms of non-public IPv4 addresses.
            "::ffff:127.0.0.1",
            "::ffff:10.0.0.1",
            "::ffff:169.254.169.254",
            "64:ff9b::7f00:1",
            "64:ff9b::a9fe:a9fe",
            "64:ff9b::c0a8:101",
            // Local-use NAT64 and IPv4-translated addresses.
            "64:ff9b:1::808:808",
            "::ffff:0:808:808",
        ] {
            assert!(!public(address), "{address}");
        }
    }
}
