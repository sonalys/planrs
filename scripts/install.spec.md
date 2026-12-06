# Self-host Installer Specification

Status: implemented (2026-12-03)

Registry: [`docs/specs/README.md`](../docs/specs/README.md).

Scope: the one-line installer a visitor pastes from the README to run planrs
with Docker Compose: the install folder and files it writes, the question
whether to start planrs, and what a later run of the same line does.

Implemented by: `scripts/install.sh`, served as
`https://raw.githubusercontent.com/sonalys/planrs/main/scripts/install.sh`.

Related: [`product.spec.md`](../docs/specs/product.spec.md) (`FR-API`: one
origin, migrations at startup, environment configuration; `FR-WORKSPACE-002`:
the first visitor creates the administrator), the README **Install** section,
and DR-0055 for why the installer works this way.

## Terms

- **Install folder**: `~/planrs`, or the folder named by `PLANRS_DIR`.
- **Install settings**: `PLANRS_PORT`, `PLANRS_BIND`, and `PLANRS_IMAGE`,
  which shape the `.env` of a new install.
- **Project**: the Compose project of the install folder, named after the
  folder the way Compose names projects.
- **Running**: both the app and the PostgreSQL service of the project are
  running.

## Functional requirements

### Running the script

- **FR-INSTALL-001** The installer shall run under any POSIX `sh` (dash,
  BusyBox ash, bash as `sh`) when its text arrives on standard input from a
  download.
- **FR-INSTALL-002** A download of the installer cut short at any point shall
  run no command.
- **FR-INSTALL-003** When Docker or Docker Compose v2 is missing, including
  when the only Compose is a v1 binary or podman-compose, the installer shall
  stop before writing anything, with a message naming what to install.
- **FR-INSTALL-020** When the Docker daemon cannot be reached, the installer
  shall stop before writing anything, say whether Docker is not running or the
  user may not use it, and exit with a non-zero status.

### The install folder

- **FR-INSTALL-004** On the first run, the installer shall create the install
  folder holding exactly a `compose.yml` and a `.env`.
- **FR-INSTALL-005** `compose.yml` shall run the published planrs image and
  PostgreSQL as a project with a fixed name, keep the database and uploaded
  files in named volumes, cap the size of both services' logs, restart both
  services unless stopped, and start the app only once the database reports
  healthy.
- **FR-INSTALL-006** A `.env` the installer writes shall hold a database
  password generated at random for that install, and shall be readable and
  writable by its owner only.
- **FR-INSTALL-028** A `.env` the installer writes shall hold
  `PLANRS_SECRET_KEY`, 32 bytes generated at random for that install as 64
  hexadecimal digits, and `compose.yml` shall give it to the app, which
  encrypts plugin secrets with it (`FR-PLUGIN-032`); a kept `.env` stays as
  it is (`FR-INSTALL-022`).
- **FR-INSTALL-029** A `.env` the installer writes shall hold
  `PLANRS_PLUGINS=off`, and `compose.yml` shall give `PLANRS_PLUGINS` to the
  app (`off` when `.env` names none), so plugins (`FR-PLUGIN-001`) are turned
  on by changing that line; a kept `.env` stays as it is
  (`FR-INSTALL-022`).
- **FR-INSTALL-007** The database shall not be published on a host port.
- **FR-INSTALL-008** By default the app shall be published on port 3000 of
  `127.0.0.1` only.
- **FR-INSTALL-009** When the default port is already in use and no port was
  chosen, the installer shall publish the app on the next free port and say
  which.
- **FR-INSTALL-010** `PLANRS_DIR` shall choose the install folder, and the
  install settings shall choose the port, the IPv4 address it is bound to, and
  the image written to `.env`.
- **FR-INSTALL-011** An install setting that is not a valid value shall stop
  the installer before it writes anything.
- **FR-INSTALL-021** When the install folder holds no `compose.yml` and holds
  anything besides a `.env` and the temporary files of an interrupted run,
  holds a `.env` without a database password, or is not a folder, the
  installer shall stop without writing into it.
- **FR-INSTALL-022** When the install folder holds a `.env` but no
  `compose.yml`, the installer shall keep that `.env` unchanged and write only
  `compose.yml`.
- **FR-INSTALL-023** When a new install folder (one without a `.env`) would
  use a project that Docker already has containers or volumes of, the
  installer shall stop without writing anything and name the project.
- **FR-INSTALL-025** Install settings given when they cannot apply, because the
  install folder already holds a `.env`, shall be reported as ignored, with
  where to change them instead.

### Starting

- **FR-INSTALL-012** When planrs is not running, the installer shall ask
  whether to start it, reading the answer from the terminal even though its
  standard input is the download; an empty answer means yes.
- **FR-INSTALL-013** `PLANRS_START=yes` or `PLANRS_START=no` shall answer that
  question without asking.
- **FR-INSTALL-014** When there is no terminal to ask on and `PLANRS_START` is
  not set, the installer shall not start planrs and shall say how to start it.
- **FR-INSTALL-015** After starting planrs, the installer shall wait until the
  app answers its setup status, then print the address to open and exit with
  status 0.
- **FR-INSTALL-016** When planrs fails to start, stops while starting, or does
  not answer within 120 seconds, the installer shall show the error or the
  app's recent logs and exit with a non-zero status.
- **FR-INSTALL-026** After the first start of a new install, the installer
  shall say whether planrs accepts connections from this computer only or
  from other devices too, and in the second case warn that whoever opens it
  first creates the administrator account.
- **FR-INSTALL-027** Whenever the installer reports planrs running while the
  workspace has no administrator yet, it shall say to open the address and
  create the administrator account.

### Running it again

- **FR-INSTALL-017** When the install folder already holds `compose.yml`, the
  installer shall leave every file in it unchanged, add none, and say that
  planrs is already set up.
- **FR-INSTALL-024** When that `compose.yml` cannot be read or does not define
  both the app and PostgreSQL services, the installer shall stop without
  starting anything.
- **FR-INSTALL-018** When planrs is running, the installer shall print its
  address and the commands to see its logs, update it, and stop it, and shall
  start nothing.
- **FR-INSTALL-019** When planrs is set up but not running, including when
  only one of its services runs, the installer shall say so and ask whether to
  start it as in FR-INSTALL-012 to FR-INSTALL-014.

## Implementation notes

- Every command with an effect runs inside `main`, called on the last line, so
  a truncated stream is a syntax error or a list of definitions
  (FR-INSTALL-002).
- `compose.yml` is moved into place last; its presence is what marks a
  finished install (FR-INSTALL-017). Temporary files are removed before they
  are written, so nothing is written through a link left at their names.
- `PLANRS_DIR` is made absolute and `.`, `..`, and repeated or trailing
  slashes are resolved before anything else, so `PLANRS_DIR=.` names the
  current folder. The project name is written into `compose.yml` as `name:`,
  computed as Compose does from the folder name (lowercased, only `a-z0-9_-`,
  leading `_` and `-` dropped), so the folder can be moved without losing its
  volumes (FR-INSTALL-005, FR-INSTALL-023). Where Compose would refuse an
  empty name, the installer uses `planrs`. A planrs source checkout in a folder named `planrs` uses
  the same project name as the default install; FR-INSTALL-023 keeps the
  installer from taking it over.
- The question is written to and read from `/dev/tty` (FR-INSTALL-012).
- Before calling Compose for the stack, on every run, the installer unsets the
  install settings, `POSTGRES_PASSWORD`, and `COMPOSE_FILE`,
  `COMPOSE_PROJECT_NAME`, `COMPOSE_PROFILES`, and `COMPOSE_ENV_FILES`, so the
  folder's files alone decide what runs.
- Compose v2 is told apart by `version --short`: Compose v1 and podman-compose,
  which Podman's `docker compose` may call, answer `1.x`. Running is read with
  `ps --filter status=running`, which every Compose v2 accepts. Readiness and FR-INSTALL-027 come from `GET /api/setup`, asked with
  curl or wget with proxies bypassed; only a 2xx answer counts.
- Session cookies are `Secure` (`src/controller/session.rs`), so the loopback
  default (FR-INSTALL-008) is the address that works without HTTPS; the
  comments in `compose.yml` explain reaching planrs from other devices.

## Acceptance criteria

- `scripts/install.test.sh` (`make install-test`) pipes the installer into
  `sh` with fake `docker`, `docker-compose`, `curl`, and `ss` commands on a
  PATH that holds nothing else but basic tools. Each requirement has at least
  one case; not automated are the 120-second timeout of FR-INSTALL-016 and
  answers that the real Compose, Docker, and app would give differently from
  the fakes. The cases: missing Docker, missing Compose, a Compose v1 binary,
  podman-compose, and a standalone Compose v2; the files, their contents, and
  the password and its file mode; a busy port and every port busy; install
  settings, a quoted folder name, `/.`, `..`, and extra slashes in
  `PLANRS_DIR`, and invalid ports, addresses, and images; an occupied folder,
  a hidden-only folder, a file at the folder's path, a `.env`-only folder, and
  a `.env` without a password; a project already in use; a `compose.yml` of
  another stack and one that cannot be read; `PLANRS_START`, no terminal, and
  the terminal question through `script` with the answers `n`, `y`, and empty;
  re-runs while stopped, half running, and running, with the messages and the
  environment Compose sees; an app that answers on the third try, a refused
  start, and an app that stops while starting; an unreachable or forbidden
  daemon; the setup and access notes with and without an administrator; and
  the installer cut after every seventh line, against a control run of the
  whole file. The fakes record any call they do not know, and the suite fails on
  one. Where a real `docker compose` exists, it also validates the generated
  files with `docker compose config`.
- CI runs the suite under Ubuntu's `sh` (dash) (FR-INSTALL-001);
  `INSTALL_SHELL=<shell>` runs it under another shell.
- Before changing the generated stack, run the installer once against a real
  Docker with a scratch `PLANRS_DIR` and `PLANRS_BIND` on a loopback address of
  its own, check that the app answers on the printed address and that a
  re-run reports it running, and remove the stack with
  `docker compose down -v`.
