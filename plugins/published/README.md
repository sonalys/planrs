# The published example index

The format-v2 store index a planrs server installs the example weather plugin
from (DR-0072, DR-0084), over `https://` from this repository:

```text
https://raw.githubusercontent.com/sonalys/planrs/main/plugins/published/index.json
```

In Settings → Plugins → Sources, paste only that URL — no index public key is
needed. Each plugin in the index is signed with its own developer ed25519 key;
when you install Weather, planrs verifies the `.wasm` signature against the
weather developer public key (`Un4lRyYh1lzMznsIjsxfSdPGgTKPN65NlK6vogh8nrk=`),
displays its fingerprint (with an optional field to compare against a key you
obtained out-of-band), and pins that developer key on the installation so every
future update must be signed by the same developer.

- `index.json` — format-v2 index entry for Weather 0.1.0, including its
  bundled SVG icon, capabilities, developer `public_key`, SHA-256, size, URL
  relative to the index (`../index/weather-0.1.0.wasm`), and developer
  `signature`.

## Updating and signing with a private maintainer key

`make plugins` rebuilds `weather-0.1.0.wasm`, signs it with the example key in
`plugins/index/dev-signing-key.txt`, and refreshes both indexes. To publish
with an out-of-repository developer key instead, update `public_key` in
`plugins/weather/planrs-plugin.toml`, pack the plugin, and run:

```sh
make plugins-publish   # PLUGIN_SIGNING_KEY=<path> to use another key file
```
