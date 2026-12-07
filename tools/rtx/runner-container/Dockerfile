# SPDX-License-Identifier: MIT
# SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
#
# Reproducible, unprivileged, Blender-free GitHub Actions self-hosted runner image
# for RTX 5090 conformance and headless Chromium (Vulkan/EGL) verification.

ARG BASE_IMAGE=nvidia/cuda:13.0.0-base-ubuntu24.04@sha256:6e43a6b02e5f16e4a715953be8b29c40acbe84aed11a61357ef0fc899967fbd9

# 0. Build pinned Git >= 2.45 from official kernel.org source tarball
#    (beiming/bench/takeover.mjs requires `git --no-lazy-fetch`, introduced in Git 2.45.0;
#     Ubuntu 24.04 apt only provides Git 2.43.0).
FROM ${BASE_IMAGE} AS git-builder
ARG GIT_VERSION=2.56.1
ARG GIT_SHA256=f0b0bf89264b9bd2e1c640363e7529643989da76281600473c50745cd34a607f
ENV DEBIAN_FRONTEND=noninteractive
RUN set -eux; \
  apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    gcc \
    libc6-dev \
    libcurl4-openssl-dev \
    libexpat1-dev \
    libpcre2-dev \
    libssl-dev \
    make \
    perl \
    xz-utils \
    zlib1g-dev \
  && rm -rf /var/lib/apt/lists/*; \
  curl -fsSL --retry 3 "https://mirrors.edge.kernel.org/pub/software/scm/git/git-${GIT_VERSION}.tar.xz" -o /tmp/git.tar.xz; \
  echo "${GIT_SHA256}  /tmp/git.tar.xz" | sha256sum -c -; \
  mkdir -p /tmp/git-src /tmp/git-root; \
  tar -xJf /tmp/git.tar.xz -C /tmp/git-src --strip-components=1; \
  make -C /tmp/git-src -j8 \
    prefix=/usr/local \
    USE_LIBPCRE2=YesPlease \
    NO_RUST=YesPlease \
    NO_TCLTK=YesPlease \
    NO_GETTEXT=YesPlease \
    INSTALL_SYMLINKS=1 \
    all install DESTDIR=/tmp/git-root; \
  rm -rf /tmp/git.tar.xz /tmp/git-src

FROM ${BASE_IMAGE}

ARG NODE_VERSION=24.23.0
ARG NODE_SHA256=2fc22187ff0f84142061112bb34fa8e1f5161172f0735b8aa98ba45917fa2369
ARG RUNNER_VERSION=2.338.2
ARG RUNNER_SHA256=baebf204307bac6193480852732f0aba2ae97b6c5597c244f4d5558390147c40
ARG PLAYWRIGHT_VERSION=1.63.0
ARG PLAYWRIGHT_INTEGRITY=sha512-rYCsBF/M5HjUch52bbtVONEFjv6Xu8sm8h72dNlR5bzIE1fvC/bxgspzkjSfU+MweEMmPM8KJebG6nnyxo5mCg==
ARG RUNNER_UID=1000
ARG RUNNER_GID=1000

ENV DEBIAN_FRONTEND=noninteractive

# 1. Base utilities, Vulkan/EGL/GLVND runtime, Python 3 (for PTY registration and pure-stdlib tests).
#    Intentionally omits Blender and mesa-vulkan-drivers (avoiding software Lavapipe ICD).
#    python3-venv 是必需的：全量集成测试（node tools/run-tests.mjs --json）里的 audio / cli / tools 三组 Python 测试
#    要 import numpy、scipy、soundfile、soxr、PIL，缺了只会整组报 DEPS_MISSING（exit 3）；npm run setup
#    没有 uv 时用 `python3 -m venv` 建仓库 .venv，Ubuntu 的 python3 不带 ensurepip，必须显式装 python3-venv。
RUN apt-get update && apt-get install -y --no-install-recommends \
    bash \
    ca-certificates \
    curl \
    debianutils \
    git \
    gnupg \
    jq \
    libdrm2 \
    libegl1 \
    libgbm1 \
    libgl1 \
    libglx0 \
    libvulkan1 \
    locales \
    procps \
    python3 \
    python3-venv \
    tar \
    tzdata \
    unzip \
    vulkan-tools \
    xz-utils \
    zstd \
  && locale-gen en_US.UTF-8 \
  && rm -rf /var/lib/apt/lists/*

# 1b. FFmpeg 8.1（与 .github/workflows/ci.yml 的 FFMPEG_URL / FFMPEG_SHA256 同一个锁定压缩包）。
#     全量集成测试里 render / offscreen / film / qa 的用例要真的调 ffmpeg 与 ffprobe，缺了它们只会静默跳过；
#     Ubuntu 24.04 自带的 6.1 低于 tools/env/spec.json 的 ffmpeg.minMajor 7，所以不用 apt 源。
ARG FFMPEG_URL=https://github.com/BtbN/FFmpeg-Builds/releases/download/autobuild-2026-09-30-13-08/ffmpeg-n8.1.3-9-g29e619e767-linux64-gpl-8.1.tar.xz
ARG FFMPEG_SHA256=97ce978979194b5cf7e06a5e68020dbdaa7a4f3294c5452b6a1bc347100dbb79
RUN set -eux; \
  curl -fsSL --retry 3 "${FFMPEG_URL}" -o /tmp/ffmpeg.tar.xz; \
  echo "${FFMPEG_SHA256}  /tmp/ffmpeg.tar.xz" | sha256sum -c -; \
  mkdir -p /opt/beiming-ffmpeg; \
  tar -xJf /tmp/ffmpeg.tar.xz -C /opt/beiming-ffmpeg --strip-components=1; \
  rm -f /tmp/ffmpeg.tar.xz; \
  ln -sf /opt/beiming-ffmpeg/bin/ffmpeg /usr/local/bin/ffmpeg; \
  ln -sf /opt/beiming-ffmpeg/bin/ffprobe /usr/local/bin/ffprobe; \
  ffmpeg -hide_banner -version | head -n 1; \
  ffprobe -hide_banner -version | head -n 1

# 2. Dedicated non-root runner user matching host UID/GID for bind-mounted state/work dirs.
RUN set -eux; \
  existing_user="$(getent passwd "${RUNNER_UID}" | cut -d: -f1 || true)"; \
  if [ -n "${existing_user}" ] && [ "${existing_user}" != "runner" ]; then \
    userdel -r "${existing_user}" 2>/dev/null || userdel "${existing_user}"; \
  fi; \
  existing_group="$(getent group "${RUNNER_GID}" | cut -d: -f1 || true)"; \
  if [ -n "${existing_group}" ] && [ "${existing_group}" != "runner" ]; then \
    groupdel "${existing_group}" 2>/dev/null || true; \
  fi; \
  groupadd --gid "${RUNNER_GID}" runner; \
  useradd --uid "${RUNNER_UID}" --gid "${RUNNER_GID}" --create-home --home-dir /home/runner --shell /bin/bash runner

# 3. Pinned Node.js 24 installed into hostedtoolcache so actions/setup-node hits cache immediately.
RUN set -eux; \
  curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.xz" -o /tmp/node.tar.xz; \
  echo "${NODE_SHA256}  /tmp/node.tar.xz" | sha256sum -c -; \
  mkdir -p "/opt/hostedtoolcache/node/${NODE_VERSION}/x64"; \
  tar -xJf /tmp/node.tar.xz --strip-components=1 -C "/opt/hostedtoolcache/node/${NODE_VERSION}/x64"; \
  touch "/opt/hostedtoolcache/node/${NODE_VERSION}/x64.complete"; \
  ln -sf "/opt/hostedtoolcache/node/${NODE_VERSION}/x64/bin/node" /usr/local/bin/node; \
  ln -sf "/opt/hostedtoolcache/node/${NODE_VERSION}/x64/bin/npm" /usr/local/bin/npm; \
  ln -sf "/opt/hostedtoolcache/node/${NODE_VERSION}/x64/bin/npx" /usr/local/bin/npx; \
  ln -sf "/opt/hostedtoolcache/node/${NODE_VERSION}/x64/bin/corepack" /usr/local/bin/corepack; \
  rm -f /tmp/node.tar.xz; \
  node -v && npm -v

# 4. Integrity-verified Playwright Chromium Headless Shell + system shared-library dependencies.
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright
RUN set -eux; \
  mkdir -p /tmp/pw-setup "${PLAYWRIGHT_BROWSERS_PATH}"; \
  curl -fsSL "https://registry.npmjs.org/playwright-core/-/playwright-core-${PLAYWRIGHT_VERSION}.tgz" -o /tmp/pw-setup/playwright-core.tgz; \
  node -e 'const fs = require("node:fs"), crypto = require("node:crypto"); const got = "sha512-" + crypto.createHash("sha512").update(fs.readFileSync("/tmp/pw-setup/playwright-core.tgz")).digest("base64"); if (got !== process.argv[1]) { console.error("integrity mismatch:", got); process.exit(1); }' "${PLAYWRIGHT_INTEGRITY}"; \
  cd /tmp/pw-setup; \
  npm init -y >/dev/null; \
  npm install --no-save --no-audit --no-fund --offline /tmp/pw-setup/playwright-core.tgz; \
  apt-get update; \
  ./node_modules/.bin/playwright-core install-deps chromium-headless-shell; \
  ./node_modules/.bin/playwright-core install chromium-headless-shell; \
  rm -rf /tmp/pw-setup /var/lib/apt/lists/* /root/.npm; \
  chown -R runner:runner "${PLAYWRIGHT_BROWSERS_PATH}"

# 5. Pinned GitHub Actions Runner + .NET runtime dependencies.
RUN set -eux; \
  mkdir -p /opt/actions-runner /runner-state /runner-work; \
  curl -fsSL "https://github.com/actions/runner/releases/download/v${RUNNER_VERSION}/actions-runner-linux-x64-${RUNNER_VERSION}.tar.gz" -o /tmp/actions-runner.tar.gz; \
  echo "${RUNNER_SHA256}  /tmp/actions-runner.tar.gz" | sha256sum -c -; \
  tar -xzf /tmp/actions-runner.tar.gz -C /opt/actions-runner; \
  rm -f /tmp/actions-runner.tar.gz; \
  apt-get update; \
  /opt/actions-runner/bin/installdependencies.sh; \
  rm -rf /var/lib/apt/lists/*; \
  chown -R runner:runner /opt/actions-runner /opt/hostedtoolcache /runner-state /runner-work /home/runner

COPY --chmod=0755 entrypoint.sh /usr/local/bin/runner-entrypoint.sh

# 5b. Replace Ubuntu 24.04 apt Git 2.43.0 with pinned Git >= 2.45 built in git-builder.
COPY --from=git-builder /tmp/git-root/usr/local/ /usr/local/
RUN set -eux; \
  apt-get purge -y git git-man; \
  ln -sf /usr/local/bin/git /usr/bin/git; \
  test "$(command -v git)" = "/usr/local/bin/git"; \
  git --version; \
  /usr/bin/git --version; \
  ! ldd /usr/local/bin/git /usr/local/libexec/git-core/git-remote-https | grep -q "not found"; \
  test -z "$(find /usr/local/bin /usr/local/libexec/git-core -xtype l)"; \
  tmp_repo="$(mktemp -d)"; \
  git -C "${tmp_repo}" init -q; \
  git -C "${tmp_repo}" -c user.name=ci -c user.email=ci@example.invalid commit --allow-empty -q -m init; \
  git -C "${tmp_repo}" --no-replace-objects --no-lazy-fetch rev-parse --verify HEAD^{commit} >/dev/null; \
  rm -rf "${tmp_repo}"

# 6. Anti-cheat build-time assertion: resolved executable regular Blender binaries MUST NOT exist.
RUN bash -euo pipefail -c ' \
  for name in blender blender-launcher blender-softwaregl; do \
    resolved="$(command -v "$name" 2>/dev/null || true)"; \
    if [ -n "$resolved" ] && [ -f "$resolved" ] && [ -x "$resolved" ]; then \
      echo "ERROR: blender executable found in PATH: $resolved" >&2; exit 3; \
    fi; \
  done; \
  set +e; \
  out="$(find / -xdev -maxdepth 4 \( -name "blender" -o -name "blender-launcher" -o -name "blender-softwaregl" \) \( -type f -o -type l \))"; \
  find_rc=$?; \
  set -e; \
  if [ "$find_rc" -ne 0 ]; then \
    echo "ERROR: failed scanning image filesystem for blender (exit ${find_rc})" >&2; exit 3; \
  fi; \
  while IFS= read -r p; do \
    if [ -n "$p" ] && [ -f "$p" ] && [ -x "$p" ]; then \
      echo "ERROR: blender executable found in image: $p" >&2; exit 3; \
    fi; \
  done <<< "$out" \
'

ENV LANG=C.UTF-8 \
    LC_ALL=C.UTF-8 \
    HOME=/home/runner \
    BEIMING_ANGLE=vulkan \
    RUNNER_TOOL_CACHE=/opt/hostedtoolcache \
    PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright \
    NVIDIA_VISIBLE_DEVICES=all \
    NVIDIA_DRIVER_CAPABILITIES=compute,graphics,utility,video,display

USER runner
WORKDIR /opt/actions-runner
ENTRYPOINT ["/usr/local/bin/runner-entrypoint.sh"]
