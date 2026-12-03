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
- Session cookies are `Secure` (`FR-AUTH`, `src/controller/session.rs`);
  browsers keep them over HTTPS or on `localhost` only, so a plain-HTTP
  address on the LAN signs nobody in.
- The first visitor of a fresh database creates the administrator
  (`FR-WORKSPACE-002`), so a fresh install reachable by others is open to
  whoever gets there first.
- Compose names a project after its folder. The default folder `~/planrs` and
  a source checkout cloned as `planrs` both make a project called `planrs`
  with services `app` and `postgres`, and a project's volumes outlive a
  deleted folder.
- The only image published for everyone is `ghcr.io/sonalys/planrs:dev`; the
  CI image job pushes to the Gitea registry.

The behavior is specified in `scripts/install.spec.md` (`FR-INSTALL`).

## Decision

- `scripts/install.sh` is the installer, and its raw GitHub URL on `main` is
  the public install command. The path is stable: moving or renaming the file
  breaks every copy of the command.
- It is one POSIX `sh` file. Every command with an effect runs in `main`,
  called on the last line, and the start question is read from `/dev/tty`.
- It embeds the Compose file instead of downloading `compose.yaml`, so one
  download is one consistent version, and the development file keeps its
  development defaults.
- It writes `~/planrs` (or `PLANRS_DIR`) with two files: `compose.yml`, the
  stack with comments on what users may change, and `.env`, mode 600, with the
  image, address, port, and a random database password. Compose reads `.env`
  on its own, so the files work without the installer.
- The files are the user's after the first run. A run that finds
  `compose.yml` changes nothing and only checks whether both services run,
  offering to start them when they do not. A `.env` found without a
  `compose.yml` is kept: its password may already guard a database.
- A new install never adopts what it did not create, except a `.env` with a
  database password (FR-INSTALL-022). It stops when the folder holds other
  files, and, unless it keeps such a `.env`, when Docker already has
  containers or volumes of the project the folder would use, naming the
  project and how to remove it. The
  project name is written into `compose.yml`, so moving the folder keeps its
  volumes.
- Recommended settings: PostgreSQL not published, named volumes for the
  database and blobs, `restart: unless-stopped`, the app waiting for a healthy
  database, logs capped at three 10 MB files per service, and the app on
  `127.0.0.1:3000`. Reaching planrs from other devices is an explicit step (an
  HTTPS reverse proxy, or `PLANRS_BIND` with `PLANRS_COOKIE_SECURE=false` on a
  trusted network), documented in the generated `compose.yml`; when the
  installer starts a new install that others can reach, it warns that the
  first visitor becomes the administrator.
- Readiness is the app answering `GET /api/setup`, which also tells whether
  the administrator still has to be created.
- Settings come from environment variables: `PLANRS_DIR` and `PLANRS_START`
  on any run, `PLANRS_PORT`, `PLANRS_BIND`, and `PLANRS_IMAGE` for a new
  install, reported as ignored otherwise. There is one question, not a wizard.

## Consequences

- **Positive** — one line from the README to a running workspace, with no
  shared default password and no database on the network. Re-running the line
  is a safe status check. The generated folder is plain Compose that users can
  read, back up, and edit.
- **Negative** — a fix to the generated stack reaches new installs only;
  existing folders keep what they were given, and the release notes must say
  what to change by hand. A server install is reachable only from that server
  until its owner adds a reverse proxy or opts into plain HTTP. Someone with a
  source checkout named `planrs` must pick another folder. The image is the
  moving `dev` tag until a versioned tag is published for everyone.
- **Invariants** — the raw URL stays valid; the installer never rewrites an
  existing `compose.yml` or `.env` (FR-INSTALL-017, FR-INSTALL-022); a new
  install without a kept `.env` never takes over an existing project
  (FR-INSTALL-023); a cut
  download runs nothing (FR-INSTALL-002); the database password is never a
  shared default (FR-INSTALL-006).
- **Follow-up** — point `PLANRS_IMAGE`'s default at a versioned tag once one
  is published to a public registry; an upgrade path that pulls and restarts
  could be added as an explicit option, never as the default re-run. The
  installer guards only one direction of the shared `planrs` project name: the
  development `compose.yaml` has no `name:`, so a checkout named `planrs`
  started after an install in `~/planrs` would replace the install's
  containers. Giving it a name of its own renames the development volumes and
  is left to a separate change.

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
- **Reuse an existing project's volumes** — after a deleted folder, the new
  random password would not match the database, and with a source checkout
  the install would replace the developer's containers.
- **An interactive wizard** — more questions to answer, and each one is a way
  for a piped run without a terminal to stall; variables cover the same
  choices.

## Code anchors

- `scripts/install.sh` — the installer and the embedded `compose.yml`.
- `scripts/install.test.sh` — the acceptance suite (`make install-test`).
- `README.md` **Install** — the public command.
