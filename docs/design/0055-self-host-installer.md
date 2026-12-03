# DR-0055: A one-line installer that writes a Compose folder and never edits it

Status: accepted (2026-12-03)

## Context

The README only explained how to run planrs from a checkout (`make up-build`),
which builds the image and uses the development `compose.yaml`: PostgreSQL
published on 5432, the password `planrs_dev`, and a build context. Someone who
arrives from GitHub wants planrs running, not a build. They will paste one
line into a terminal, possibly paste it again weeks later, and expect the
second run to tell them what state planrs is in rather than start over.

Constraints that shape the answer:

- `curl … | sh` runs whatever arrived so far, and on Debian and Ubuntu `sh`
  is dash, so the script must be POSIX and safe against a cut download.
- Its standard input is the script, so it cannot read an answer from stdin.
- Session cookies are `Secure` (FR-AUTH, `src/controller/session.rs`);
  browsers keep them over HTTPS or on `localhost` only, so a plain-HTTP
  address on the LAN signs nobody in.
- The first visitor of a fresh database creates the administrator
  (FR-WORKSPACE), so a fresh install reachable by others is open to whoever
  gets there first.
- The only image published for everyone is `ghcr.io/sonalys/planrs:dev`; the
  CI image job pushes to the Gitea registry.

The behavior is specified in `scripts/install.spec.md` (`FR-INSTALL`).

## Decision

- `scripts/install.sh` is the installer, and its raw GitHub URL on `main` is
  the public install command. The path is stable: moving or renaming the file
  breaks every copy of the command.
- It is one POSIX `sh` file. All work happens in `main`, called on the last
  line, and the start question is read from `/dev/tty`.
- It embeds the Compose file instead of downloading `compose.yaml`, so one
  download is one consistent version, and the development file keeps its
  development defaults.
- It writes `~/planrs` (or `PLANRS_DIR`) with two files: `compose.yml`, the
  stack with comments on what users may change, and `.env`, mode 600, with the
  image, address, port, and a random database password. Compose reads `.env`
  on its own, so the files work without the installer.
- The files are the user's after the first run. A run that finds
  `compose.yml` changes nothing and only checks whether both services run,
  offering to start them when they do not.
- Recommended settings: PostgreSQL not published, named volumes for the
  database and blobs, `restart: unless-stopped`, the app waiting for a healthy
  database, and the app on `127.0.0.1:3000`. Reaching planrs from other
  devices is an explicit step (an HTTPS reverse proxy, or `PLANRS_BIND` with
  `PLANRS_COOKIE_SECURE=false` on a trusted network), documented in the
  generated `compose.yml`.
- Settings come from environment variables on the first run
  (`PLANRS_DIR`, `PLANRS_PORT`, `PLANRS_BIND`, `PLANRS_IMAGE`) and
  `PLANRS_START` on any run; there is one question, not a wizard.

## Consequences

- **Positive** — one line from the README to a running workspace, with no
  shared default password and no database on the network. Re-running the line
  is a safe status check. The generated folder is plain Compose that users can
  read, back up, and edit.
- **Negative** — a fix to the generated stack reaches new installs only;
  existing folders keep what they were given, and the release notes must say
  what to change by hand. A server install is reachable only from that server
  until its owner adds a reverse proxy or opts into plain HTTP. The image is
  the moving `dev` tag until a versioned tag is published for everyone.
- **Invariants** — the raw URL stays valid; the installer never rewrites an
  existing `compose.yml` or `.env` (FR-INSTALL-017); a cut download runs
  nothing (FR-INSTALL-002); the database password is never a shared default
  (FR-INSTALL-006).
- **Follow-up** — point `PLANRS_IMAGE`'s default at a versioned tag once one
  is published to a public registry; an `--upgrade` path that pulls and
  restarts could be added as an explicit option, never as the default re-run.

## Alternatives considered

- **Download the repository's `compose.yaml`** — it carries development
  defaults (published PostgreSQL, a fixed password, a build context) and a
  second download that can disagree with the script's version.
- **Bind `0.0.0.0` and turn off `Secure` cookies by default** — sign-in would
  work from the LAN over HTTP, but session cookies would travel in clear text
  and the empty workspace's administrator account would be open to the
  network on first start.
- **Bind mounts inside the install folder** — easier to see, but PostgreSQL
  and the app run as different non-root users, so the folders need ownership
  fixes per platform; named volumes need none.
- **Regenerate or upgrade the files on every run** — would overwrite users'
  edits and could replace the password of an existing database.
- **An interactive wizard** — more questions to answer, and each one is a way
  for a piped run without a terminal to stall; variables cover the same
  choices.

## Code anchors

- `scripts/install.sh` — the installer and the embedded `compose.yml`.
- `scripts/install.test.sh` — the acceptance suite (`make install-test`).
- `README.md` **Install** — the public command.
