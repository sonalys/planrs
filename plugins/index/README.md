# The example plugin index

A signed index (DR-0072) holding the example weather plugin, for development
and tests:

- `index.json` — the index: the weather plugin, version 0.1.0, its file's
  SHA-256 and size, and its URL relative to the index
  (`weather-0.1.0.wasm`).
- `index.json.sig` — the base64 ed25519 signature of `index.json`'s exact
  bytes.
- `weather-0.1.0.wasm` — the packed plugin: the component built from
  `plugins/weather/` with its manifest in the `planrs-plugin` custom section.
- `dev-signing-key.txt` — the secret key that signs the index.

> **The signing key here is for this example only.** It is committed to the
> repository, so anyone can sign anything with it, and a signature made with
> it proves nothing. Never pin its public key on a server that matters. Make
> a key of your own with `planrs-plugin keygen` and keep its secret half out
> of every repository.

## Using it

The index's public key, to pin when adding the index:

```text
Un4lRyYh1lzMznsIjsxfSdPGgTKPN65NlK6vogh8nrk=
```

A server reads a `file:` index only with `PLANRS_PLUGIN_FILE_INDEXES=on`
(FR-PLUGIN-003), and plugins only with `PLANRS_PLUGINS=on`:

```sh
PLANRS_PLUGINS=on PLANRS_PLUGIN_FILE_INDEXES=on cargo run
```

Then add the index `file:///<checkout>/plugins/index/index.json` with the
public key above, in the administrator's plugin settings.

## Rebuilding and signing it again

`make plugins` builds the weather and fixture plugins for `wasm32-wasip2`
(each into its own `target/`), packs them, adds the weather plugin to
`index.json`, and signs the index again with `dev-signing-key.txt`. A
rebuilt file may have another SHA-256, so commit the index, its signature,
and the file together.

By hand, with the `planrs-plugin` tool of `crates/planrs-plugins`:

```sh
cargo run -p planrs-plugins --bin planrs-plugin -- pack \
  --component plugins/weather/target/wasm32-wasip2/release/planrs_weather_plugin.wasm \
  --manifest plugins/weather/planrs-plugin.toml --wit plugins/weather/wit \
  --out plugins/index/weather-0.1.0.wasm
cargo run -p planrs-plugins --bin planrs-plugin -- index-add \
  --index plugins/index/index.json --plugin-file plugins/index/weather-0.1.0.wasm \
  --url weather-0.1.0.wasm
cargo run -p planrs-plugins --bin planrs-plugin -- index-sign \
  --index plugins/index/index.json --key plugins/index/dev-signing-key.txt
```

`planrs-plugin inspect <file.wasm>` prints a packed file's manifest and
typed functions, or why a server would refuse it.
