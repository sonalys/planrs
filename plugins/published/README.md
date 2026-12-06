# The published example index

The index a planrs server installs the example weather plugin from
(DR-0072), over `https://` from this repository:

```text
https://raw.githubusercontent.com/sonalys/planrs/main/plugins/published/index.json
```

Its public key, to pin when adding the index:

```text
WP1LmZgzrSb081L6fT3Akc/Q4V7q1D8u17up+wwBGl4=
```

- `index.json` — the weather plugin, version 0.1.0, its file's SHA-256 and
  size, and its URL relative to the index (`../index/weather-0.1.0.wasm`, the
  file the development index in [`../index/`](../index/README.md) holds, so
  the repository keeps one copy).
- `index.json.sig` — the base64 ed25519 signature of `index.json`'s exact
  bytes.

Unlike the development index, this one is signed by a key whose secret half
is **not** in any repository: it is kept by the maintainer, outside the
checkout (by default `~/.config/planrs/plugin-index-signing-key.txt`, readable
by its owner only). Never commit it. A server only installs what this key
signed, so whoever holds it decides what that server may run.

## Signing it again

After `make plugins` rebuilds the weather plugin (which updates both
indexes' entries), sign this index with the kept key:

```sh
make plugins-publish   # PLUGIN_SIGNING_KEY=<path> to use another key file
```

A new key (`planrs-plugin keygen`) means a new public key here and in the
README, and every server that pinned the old one adds the index again.
