# The example plugin index

A format-v2 plugin store index (DR-0072, DR-0084) holding the example weather
plugin, for development and tests:

- `index.json` — the format-v2 store index: the weather plugin's metadata,
  bundled SVG icon, capabilities, developer `public_key`, and version 0.1.0
  with its SHA-256, size, URL (`weather-0.1.0.wasm`), and developer
  `signature`.
- `weather-0.1.0.wasm` — the packed plugin: the component built from
  `plugins/weather/` with its manifest (including `public_key` and bundled
  icon) in the `planrs-plugin` custom section.
- `weather-0.1.0.wasm.sig` — the base64 ed25519 signature of
  `weather-0.1.0.wasm`'s exact bytes made with `dev-signing-key.txt`.
- `dev-signing-key.txt` — the example developer secret key that signs
  `weather-0.1.0.wasm`.

> **The signing key here is for this example only.** It is committed to the
> repository, so anyone can sign anything with it, and a signature made with
> it proves nothing. Never trust its public key for production plugins. Make a
> developer key of your own with `planrs-plugin keygen`, set `public_key` in
> `planrs-plugin.toml`, and keep the secret half out of every repository.

## Using it

The example weather developer public key (verified automatically on install
and shown in the install dialog so you can compare it):

```text
Un4lRyYh1lzMznsIjsxfSdPGgTKPN65NlK6vogh8nrk=
```

A server reads a `file:` index only with `PLANRS_PLUGIN_FILE_INDEXES=on`
(FR-PLUGIN-003), and plugins only with `PLANRS_PLUGINS=on`:

```sh
PLANRS_PLUGINS=on PLANRS_PLUGIN_FILE_INDEXES=on cargo run
```

Then open Settings → Plugins → Sources and paste the index URL:

```text
file:///<checkout>/plugins/index/index.json
```

## Rebuilding and signing it again

`make plugins` builds the weather and fixture plugins for `wasm32-wasip2`
(each into its own `target/`), packs them (embedding `plugins/weather/icon.svg`
into the weather manifest), signs `weather-0.1.0.wasm` with
`dev-signing-key.txt`, and updates both `plugins/index/index.json` and
`plugins/published/index.json`. Commit the index, the `.wasm` file, and its
`.sig` together.

By hand, with the `planrs-plugin` tool of `crates/planrs-plugins`:

```sh
cargo run -p planrs-plugins --bin planrs-plugin -- pack \
  --component plugins/weather/target/wasm32-wasip2/release/planrs_weather_plugin.wasm \
  --manifest plugins/weather/planrs-plugin.toml --wit plugins/weather/wit \
  --out plugins/index/weather-0.1.0.wasm
cargo run -p planrs-plugins --bin planrs-plugin -- sign \
  --plugin-file plugins/index/weather-0.1.0.wasm --key plugins/index/dev-signing-key.txt
cargo run -p planrs-plugins --bin planrs-plugin -- index-add \
  --index plugins/index/index.json --plugin-file plugins/index/weather-0.1.0.wasm \
  --url weather-0.1.0.wasm
```

`planrs-plugin inspect <file.wasm>` prints a packed file's manifest and
typed functions, or why a server would refuse it.
