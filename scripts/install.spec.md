# Self-host Installer Specification

Status: implemented (2026-12-03)

Registry: [`docs/specs/README.md`](../docs/specs/README.md).

Scope: the one-line installer a visitor pastes from the README to run planrs
with Docker Compose: the install folder and files it writes, the question
whether to start planrs, and what a later run of the same line does.

Implemented by: `scripts/install.sh`, served as
`https://raw.githubusercontent.com/sonalys/planrs/main/scripts/install.sh`.

Related: [`product.spec.md`](../docs/specs/product.spec.md) (`FR-API`: one
origin, migrations at startup, environment configuration), the README
**Install** section, and DR-0055 for why the installer works this way.

## Terms

- **Install folder**: `~/planrs`, or the folder named by `PLANRS_DIR`.
- **Install settings**: `PLANRS_DIR`, `PLANRS_PORT`, `PLANRS_BIND`, and
  `PLANRS_IMAGE`, read only by the run that writes the install folder.
- **Running**: both the app and the PostgreSQL service of the install folder's
  Compose project are running.

## Functional requirements

### Running the script

- **FR-INSTALL-001** The installer shall run under any POSIX `sh` (dash,
  BusyBox ash, bash as `sh`) when its text arrives on standard input from a
  download.
- **FR-INSTALL-002** A download of the installer cut short at any point shall
  run no command.
- **FR-INSTALL-003** When Docker or Docker Compose is missing, the installer
  shall stop before writing anything, with a message naming what to install.

### The install folder

- **FR-INSTALL-004** On the first run, the installer shall create the install
  folder holding exactly a `compose.yml` and a `.env`.
- **FR-INSTALL-005** `compose.yml` shall run the published planrs image and
  PostgreSQL, keep the database and uploaded files in named volumes, restart
  both services unless stopped, and start the app only once the database
  reports healthy.
- **FR-INSTALL-006** `.env` shall hold a database password generated at random
  for that install, and shall be readable and writable by its owner only.
- **FR-INSTALL-007** The database shall not be published on a host port.
- **FR-INSTALL-008** By default the app shall be published on port 3000 of
  `127.0.0.1` only.
- **FR-INSTALL-009** When the default port is already in use and no port was
  chosen, the installer shall publish the app on the next free port and say
  which.
- **FR-INSTALL-010** The install settings shall choose the install folder,
  port, bound address, and image written to `.env`.
- **FR-INSTALL-011** An install setting that is not a valid value shall stop
  the installer before it writes anything.
- **FR-INSTALL-021** When the install folder exists, is not empty, and holds no
  `compose.yml`, the installer shall stop without writing into it.

### Starting

- **FR-INSTALL-012** When planrs is not running, the installer shall ask
  whether to start it, reading the answer from the terminal even though its
  standard input is the download; an empty answer means yes.
- **FR-INSTALL-013** `PLANRS_START=yes` or `PLANRS_START=no` shall answer that
  question without asking.
- **FR-INSTALL-014** When there is no terminal to ask on and `PLANRS_START` is
  not set, the installer shall not start planrs and shall say how to start it.
- **FR-INSTALL-015** After starting planrs, the installer shall wait until the
  app answers HTTP, then print the address to open and exit with status 0.
- **FR-INSTALL-016** When planrs fails to start, stops while starting, or does
  not answer after about two minutes, the installer shall show the error or
  the app's recent logs and exit with a non-zero status.

### Running it again

- **FR-INSTALL-017** When the install folder already holds `compose.yml`, the
  installer shall leave every file in it unchanged and say that planrs is
  already set up.
- **FR-INSTALL-018** When planrs is running, the installer shall print its
  address and the commands to see its logs, update it, and stop it, and shall
  start nothing.
- **FR-INSTALL-019** When planrs is set up but not running, the installer shall
  say so and ask whether to start it as in FR-INSTALL-012 to FR-INSTALL-014.
- **FR-INSTALL-020** When the Docker daemon cannot be reached, the installer
  shall say whether Docker is not running or the user may not use it, and exit
  with a non-zero status, keeping the files it wrote so the next run continues.

## Implementation notes

- Every statement runs inside `main`, called on the last line, so a truncated
  stream is a syntax error or a list of definitions (FR-INSTALL-002).
- `compose.yml` is moved into place last; its presence is what marks a
  finished install (FR-INSTALL-017). A folder holding only `.env` and the
  temporary files of an interrupted run is still treated as free
  (FR-INSTALL-021).
- The question is written to and read from `/dev/tty` (FR-INSTALL-012).
- After the first run, the installer unsets the install settings before
  calling Compose, so `.env` alone decides the port, address, and image.
- Session cookies are `Secure` (`src/controller/session.rs`), so the loopback
  default (FR-INSTALL-008) is the address that works without HTTPS; the
  comments in `compose.yml` explain reaching planrs from other devices.

## Acceptance criteria

- `scripts/install.test.sh` (`make install-test`) pipes the installer into
  `sh` with fake `docker`, `curl`, and `ss` commands and covers every
  requirement above: missing Docker, the files and their contents, the
  password and its file mode, a busy port, install settings and invalid
  values, an occupied folder, `PLANRS_START`, no terminal, the terminal
  question through `script`, re-runs while stopped and while running, a failed
  start, an unreachable or forbidden daemon, and the installer cut after every
  seventh line. Where a real `docker compose` exists, it also validates the
  generated files with `docker compose config`.
- CI runs the suite under Ubuntu's `sh` (dash) (FR-INSTALL-001);
  `INSTALL_SHELL=<shell>` runs it under another shell.
- Before changing the generated stack, run the installer once against a real
  Docker with a scratch `PLANRS_DIR`, check that the app answers on the
  printed address, and remove the stack with `docker compose down -v`.
