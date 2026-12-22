FROM rust:1.100-bookworm@sha256:ee8a3230f0354f37138a93947f3e75893448215e160623e125340aa2da114b1d AS rust-manifests

WORKDIR /app
COPY Cargo.toml Cargo.lock ./
COPY crates/authz/Cargo.toml ./crates/authz/Cargo.toml
COPY crates/planrs-api/Cargo.toml ./crates/planrs-api/Cargo.toml
COPY crates/planrs-auth/Cargo.toml ./crates/planrs-auth/Cargo.toml
COPY crates/planrs-automation/Cargo.toml ./crates/planrs-automation/Cargo.toml
COPY crates/planrs-crdt/Cargo.toml ./crates/planrs-crdt/Cargo.toml
COPY crates/planrs-link-preview/Cargo.toml ./crates/planrs-link-preview/Cargo.toml
COPY crates/planrs-local-graphql/Cargo.toml ./crates/planrs-local-graphql/Cargo.toml
COPY crates/planrs-net/Cargo.toml ./crates/planrs-net/Cargo.toml
COPY crates/planrs-plugins/Cargo.toml ./crates/planrs-plugins/Cargo.toml
COPY crates/planrs-richtext/Cargo.toml ./crates/planrs-richtext/Cargo.toml
COPY crates/planrs-themes/Cargo.toml ./crates/planrs-themes/Cargo.toml
COPY crates/planrs-wasm/Cargo.toml ./crates/planrs-wasm/Cargo.toml

RUN mkdir -p src \
      crates/authz/src crates/planrs-api/src crates/planrs-auth/src \
      crates/planrs-automation/src crates/planrs-crdt/src \
      crates/planrs-link-preview/src crates/planrs-local-graphql/src \
      crates/planrs-net/src crates/planrs-plugins/src/bin \
      crates/planrs-richtext/src crates/planrs-themes/src/bin \
      crates/planrs-wasm/src \
    && printf 'fn main() {}\n' > src/main.rs \
    && printf '' > src/lib.rs \
    && printf 'fn main() {}\n' > crates/planrs-plugins/src/bin/planrs-plugin.rs \
    && printf 'fn main() {}\n' > crates/planrs-themes/src/bin/planrs-theme.rs \
    && for c in authz planrs-api planrs-auth planrs-automation planrs-crdt \
                planrs-link-preview planrs-local-graphql planrs-net \
                planrs-plugins planrs-richtext planrs-themes planrs-wasm; do \
         printf '' > "crates/$c/src/lib.rs"; \
       done

FROM rust-manifests AS builder

RUN cargo build --release --locked --bin planrs \
    && for p in planrs authz planrs-api planrs-auth planrs-automation planrs-crdt \
                planrs-link-preview planrs-net planrs-plugins planrs-richtext planrs-themes; do \
         cargo clean --release -p "$p"; \
       done \
    && rm -rf src \
         crates/authz/src crates/planrs-api/src crates/planrs-auth/src \
         crates/planrs-automation/src crates/planrs-crdt/src \
         crates/planrs-link-preview/src crates/planrs-net/src \
         crates/planrs-plugins/src crates/planrs-richtext/src \
         crates/planrs-themes/src

COPY crates/authz/src ./crates/authz/src
COPY crates/planrs-api/src ./crates/planrs-api/src
COPY crates/planrs-auth/src ./crates/planrs-auth/src
COPY crates/planrs-automation/src ./crates/planrs-automation/src
COPY crates/planrs-crdt/src ./crates/planrs-crdt/src
COPY crates/planrs-link-preview/src ./crates/planrs-link-preview/src
COPY crates/planrs-net/src ./crates/planrs-net/src
COPY crates/planrs-plugins/src ./crates/planrs-plugins/src
COPY crates/planrs-richtext/src ./crates/planrs-richtext/src
COPY crates/planrs-themes/src ./crates/planrs-themes/src
COPY migrations ./migrations
COPY src ./src
COPY wit ./wit

RUN cargo build --release --locked --bin planrs

FROM --platform=$BUILDPLATFORM rust:1.100-bookworm@sha256:ee8a3230f0354f37138a93947f3e75893448215e160623e125340aa2da114b1d AS wasm

WORKDIR /app
RUN binaryen_version=133 \
    && arch="$(dpkg --print-architecture)" \
    && case "$arch" in \
        amd64) binaryen_arch=x86_64; binaryen_sha=2dc9c7813f5375db93d96ead4b78222fcc3e2677bbb832297af4797782a37489 ;; \
        arm64) binaryen_arch=aarch64; binaryen_sha=89c07ea56faf38d0fbecf36ca8ec0721756716185f265b568e133d427f299bf8 ;; \
        *) echo "unsupported architecture: $arch" >&2; exit 1 ;; \
    esac \
    && curl -fsSL "https://github.com/WebAssembly/binaryen/releases/download/version_${binaryen_version}/binaryen-version_${binaryen_version}-${binaryen_arch}-linux.tar.gz" \
        -o /tmp/binaryen.tar.gz \
    && printf '%s  /tmp/binaryen.tar.gz\n' "$binaryen_sha" | sha256sum -c - \
    && tar -xzf /tmp/binaryen.tar.gz --strip-components=2 -C /usr/local/bin \
        "binaryen-version_${binaryen_version}/bin/wasm-opt" \
    && rm -f /tmp/binaryen.tar.gz \
    && rustup target add wasm32-unknown-unknown \
    && cargo install wasm-bindgen-cli --version 0.2.130 --locked

COPY --from=rust-manifests /app/ ./
RUN cargo build -p planrs-wasm --profile wasm-release --locked --target wasm32-unknown-unknown --lib \
    && for p in authz planrs-api planrs-auth planrs-automation planrs-crdt \
                planrs-local-graphql planrs-richtext planrs-themes planrs-wasm; do \
         cargo clean --profile wasm-release --target wasm32-unknown-unknown -p "$p"; \
       done \
    && rm -rf crates/authz/src crates/planrs-api/src crates/planrs-auth/src \
         crates/planrs-automation/src crates/planrs-crdt/src \
         crates/planrs-local-graphql/src crates/planrs-richtext/src \
         crates/planrs-themes/src crates/planrs-wasm/src

COPY crates/authz/src ./crates/authz/src
COPY crates/planrs-api/src ./crates/planrs-api/src
COPY crates/planrs-auth/src ./crates/planrs-auth/src
COPY crates/planrs-automation/src ./crates/planrs-automation/src
COPY crates/planrs-crdt/src ./crates/planrs-crdt/src
COPY crates/planrs-local-graphql/src ./crates/planrs-local-graphql/src
COPY crates/planrs-richtext/src ./crates/planrs-richtext/src
COPY crates/planrs-themes/src ./crates/planrs-themes/src
COPY crates/planrs-wasm/src ./crates/planrs-wasm/src

RUN cargo build -p planrs-wasm --profile wasm-release --locked --target wasm32-unknown-unknown --lib \
    && wasm-bindgen --target web --typescript \
        --out-name planrs \
        --remove-name-section --remove-producers-section \
        target/wasm32-unknown-unknown/wasm-release/planrs_wasm.wasm \
        --out-dir /wasm \
    && wasm-opt -Oz \
        --enable-bulk-memory \
        --enable-sign-ext \
        --enable-nontrapping-float-to-int \
        --enable-reference-types \
        --enable-multivalue \
        /wasm/planrs_bg.wasm -o /wasm/planrs_bg.opt.wasm \
    && mv -f /wasm/planrs_bg.opt.wasm /wasm/planrs_bg.wasm \
    && chmod 644 /wasm/* \
    && touch -d '@0' /wasm/*

FROM --platform=$BUILDPLATFORM oven/bun:1@sha256:01967713f1169462f5d7a800801b3371a1061262bb44b9425a9049cee5d8eed8 AS web

WORKDIR /web
COPY web/package.json web/bun.lock ./
RUN bun install --frozen-lockfile --prefer-offline

COPY web/index.html web/svelte.config.js web/vite.config.ts web/tsconfig.json web/tsconfig.app.json web/tsconfig.node.json web/tsconfig.scripts.json ./
COPY web/scripts/devSessionCookie.ts ./scripts/devSessionCookie.ts
COPY web/public ./public
COPY web/src ./src
COPY --from=wasm /wasm ./src/wasm

ARG PLANRS_BUILD_VERSION=""
RUN set -eu; \
    bun -e "import { readFileSync } from 'node:fs'; import init, { WasmCrdtDocument } from './src/wasm/planrs.js'; await init({ module_or_path: readFileSync('./src/wasm/planrs_bg.wasm') }); new WasmCrdtDocument().free();"; \
    version="${PLANRS_BUILD_VERSION}"; \
    if [ -z "$version" ]; then \
        find . -path ./node_modules -prune -o -type f -print0 > /tmp/web-inputs.lst; \
        LC_ALL=C sort -z /tmp/web-inputs.lst | xargs -0 sha256sum > /tmp/web-inputs.sha; \
        version="$(sha256sum /tmp/web-inputs.sha | cut -c1-16)"; \
        rm -f /tmp/web-inputs.lst /tmp/web-inputs.sha; \
    fi; \
    PLANRS_BUILD_VERSION="$version" bun run build

FROM --platform=$BUILDPLATFORM eclipse-temurin:24-jdk-noble@sha256:dacac8e9a0df0d2bd24e702b4431132875c249930b70555ebd7ca285b5bee684 AS android

ENV ANDROID_HOME=/opt/android-sdk \
    ANDROID_SDK_ROOT=/opt/android-sdk
ENV PATH="${ANDROID_HOME}/cmdline-tools/latest/bin:${ANDROID_HOME}/platform-tools:${PATH}"

RUN apt-get update \
    && apt-get install --yes --no-install-recommends curl unzip ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p "${ANDROID_HOME}/cmdline-tools" \
    && curl -fsSL "https://dl.google.com/android/repository/commandlinetools-linux-13114758_latest.zip" \
        -o /tmp/cmdline-tools.zip \
    && printf '7ec965280a073311c339e571cd5de778b9975026cfcbe79f2b1cdcb1e15317ee  /tmp/cmdline-tools.zip\n' | sha256sum -c - \
    && unzip -q /tmp/cmdline-tools.zip -d "${ANDROID_HOME}/cmdline-tools" \
    && mv "${ANDROID_HOME}/cmdline-tools/cmdline-tools" "${ANDROID_HOME}/cmdline-tools/latest" \
    && rm -f /tmp/cmdline-tools.zip \
    && (yes || true) | sdkmanager --licenses >/dev/null \
    && sdkmanager "platforms;android-37.0" "platforms;android-37.2" "build-tools;37.0.0" "build-tools;36.0.0"

COPY --from=oven/bun:1@sha256:01967713f1169462f5d7a800801b3371a1061262bb44b9425a9049cee5d8eed8 /usr/local/bin/bun /usr/local/bin/bun

WORKDIR /mobile
COPY mobile/package.json mobile/bun.lock ./
RUN bun install --frozen-lockfile --prefer-offline

COPY mobile/android/gradlew mobile/android/gradle.properties ./android/
COPY mobile/android/gradle ./android/gradle
RUN cd /mobile/android && ./gradlew --version --no-daemon

COPY mobile/capacitor.config.json ./
COPY mobile/android/build.gradle mobile/android/settings.gradle mobile/android/variables.gradle ./android/
COPY mobile/android/app/build.gradle mobile/android/app/proguard-rules.pro ./android/app/
RUN mkdir -p /mobile/fallback /mobile/android/app/src/main/assets /mobile/android/app/src/main/res/xml /mobile/android/app/src/main/java/app/planrs/android \
    && printf '<!doctype html>\n' > /mobile/fallback/index.html \
    && printf '<manifest />\n' > /mobile/android/app/src/main/AndroidManifest.xml \
    && printf 'package app.planrs.android\nimport androidx.compose.runtime.Composable\n@Composable fun prewarmStub() {}\n' > /mobile/android/app/src/main/java/app/planrs/android/PrewarmStub.kt \
    && bun run cap:sync \
    && cd /mobile/android \
    && ./gradlew assembleRelease --no-daemon \
    && rm -rf /mobile/fallback /mobile/android/app/src /mobile/android/app/build

COPY mobile/fallback ./fallback
COPY mobile/android/app/src/main ./android/app/src/main
RUN bun run cap:sync

ARG PLANRS_ANDROID_VERSION_CODE=1
ARG PLANRS_ANDROID_VERSION_NAME=0.1.0

RUN --mount=type=secret,id=android_keystore,target=/run/secrets/android_keystore,required=false \
    --mount=type=secret,id=android_signing_env,target=/run/secrets/android_signing_env,required=false \
    set -eu; \
    if [ -s /run/secrets/android_keystore ] && [ -s /run/secrets/android_signing_env ]; then \
        set -a; \
        . /run/secrets/android_signing_env; \
        set +a; \
        export PLANRS_ANDROID_KEYSTORE=/run/secrets/android_keystore; \
    fi; \
    cd /mobile/android; \
    ./gradlew assembleRelease \
        "-PplanrsVersionCode=${PLANRS_ANDROID_VERSION_CODE}" \
        "-PplanrsVersionName=${PLANRS_ANDROID_VERSION_NAME}" \
        --no-daemon; \
    mkdir -p /android-dist; \
    cp /mobile/android/app/build/outputs/apk/release/app-release.apk /android-dist/planrs.apk; \
    "${ANDROID_HOME}/build-tools/37.0.0/apksigner" verify --min-sdk-version 26 /android-dist/planrs.apk; \
    sha="$(sha256sum /android-dist/planrs.apk | awk '{print $1}')"; \
    size="$(stat -c '%s' /android-dist/planrs.apk)"; \
    published_at="$(date -u '+%Y-%m-%dT%H:%M:%SZ')"; \
    printf '{"version_code":%s,"version_name":"%s","sha256":"%s","size":%s,"min_sdk":26,"published_at":"%s"}\n' \
        "${PLANRS_ANDROID_VERSION_CODE}" \
        "${PLANRS_ANDROID_VERSION_NAME}" \
        "${sha}" \
        "${size}" \
        "${published_at}" > /android-dist/metadata.json

FROM scratch AS web-export
COPY --from=web /web/dist /web/dist

FROM scratch AS android-export
COPY --from=android /android-dist /android-dist

FROM debian:bookworm-slim@sha256:8fc23199a66929a35c183c2592c022cd5a99f07fd512fc0e1b9cee4b7329fe2c AS runtime

RUN apt-get update \
    && apt-get install --yes --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --system --gid 10001 planrs \
    && useradd --system --uid 10001 --gid planrs --no-create-home \
        --shell /usr/sbin/nologin planrs

WORKDIR /app

RUN mkdir -p /app/data/blobs /app/android && chown -R 10001:10001 /app/data /app/android
COPY --from=android --chown=10001:10001 /android-dist /app/android
COPY --from=web /web/dist /app/web
COPY --from=builder /app/target/release/planrs /usr/local/bin/planrs

ENV RUST_LOG=info \
    PLANRS_WEB_DIR=/app/web \
    PLANRS_BLOB_DIR=/app/data/blobs \
    PLANRS_ANDROID_DIR=/app/android
EXPOSE 3000
USER 10001:10001

ENTRYPOINT ["/usr/local/bin/planrs"]
