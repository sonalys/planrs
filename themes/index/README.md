# Example Theme Store Index

A format-v1 Theme Store index (DR-0105) holding the `Apple Glass` reference
theme for development, testing, and demonstrating the planrs theming system:

- `index.json` — format-v1 store index referencing `apple-glass-1.0.0.planrstheme.json`
  with its SHA-256 digest, size, preview swatches, bundled icon, developer
  `public_key`, and ed25519 `signature`.
- `apple-glass-1.0.0.planrstheme.json` — the validated `planrs:theme@1` package
  built from `themes/apple-glass/theme.json`.
- `apple-glass-1.0.0.planrstheme.json.sig` — base64 ed25519 signature of the
  package bytes made with `dev-signing-key.txt`.
- `dev-signing-key.txt` — example developer secret key used for this repository
  index.

> **The signing key here is for this example only.** Because it is committed to
> the repository, never trust its public key for production themes. Create your
> own developer key with `planrs-theme keygen`, put its `public_key` in your
> theme manifest, and keep the secret key outside git.

## Using it locally

A server reads `file:` theme indexes only when `PLANRS_THEME_FILE_INDEXES=on`
(`FR-THEME-010`):

```sh
PLANRS_THEME_FILE_INDEXES=on bash scripts/cargo run
```

Then open **Settings → Appearance → Sources** and add:

```text
file:///<checkout>/themes/index/index.json
```

Developer public key (`ea88:fa7e:e591:7beb`):

```text
otHHlJYfPnCYkrn5LRjZJmUskyRoWlqBWfhb1tO/Hvk=
```

## Rebuilding and signing

Run `make themes` from the repository root to validate
`themes/apple-glass/theme.json`, copy it into `themes/index/`, sign it with
`dev-signing-key.txt`, and update both `themes/index/index.json` and
`themes/published/index.json`.
