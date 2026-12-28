# A tenant's home: sshd as the unprivileged tenant on the tenant's own disk, with Node, Python, uv and git.
# Image size: 842 MB on arm64 (docker image ls, 2026-11-16): 732 MB before /opt/x402, 709 MB on bookworm.
# Debian trixie since 2026-11-16: glibc 2.41, so a binary built on a current distribution starts as it is
# (OpenHuman's aarch64 build needs 2.39; bookworm has 2.36). BASE=debian:bookworm-slim builds the old box.
ARG BASE=debian:trixie-slim
FROM ${BASE}
ARG TARGETARCH
ARG NODE_VERSION=22.23.4
ARG UV_VERSION=0.13.7
# No setuid path out of tenant, and no package host keys: the real one is generated on the disk.
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    openssh-server openssh-client python3 python3-venv python3-pip git curl jq rsync tmux ca-certificates procps xz-utils \
  && rm -rf /var/lib/apt/lists/* \
  && find / -xdev -perm /6000 -type f -exec chmod a-s {} + \
  && rm -f /etc/ssh/ssh_host_*
# The legacy builder leaves TARGETARCH empty: fall back to the build machine's own arch.
RUN set -eu; arch="${TARGETARCH:-$(dpkg --print-architecture)}"; \
  case "$arch" in \
    arm64) node=arm64; node_sha=6287aa46b6c375d816e63ae66d024fbbfd70404825aabdfdf898a970871d2f4b; \
           uv=aarch64; uv_sha=71279f8d3c67241e807b9d8db872d1bf541579fb9f08b7d1eb1682196d1e57dc ;; \
    amd64) node=x64; node_sha=1805bcd35e6815559bd2eb97db438d3fdb0eb3a5e6a977b7c1badca76337e9ce; \
           uv=x86_64; uv_sha=c5221ff41b7892bfc223543883600125f6a47fe845093e0f5bdff4f359196d83 ;; \
    *) echo "unsupported arch $arch" >&2; exit 1 ;; \
  esac; \
  curl -fsSLo /tmp/node.tar.xz "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-${node}.tar.xz"; \
  echo "$node_sha  /tmp/node.tar.xz" | sha256sum -c -; \
  tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1 --no-same-owner; \
  curl -fsSLo /tmp/uv.tar.gz "https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/uv-${uv}-unknown-linux-gnu.tar.gz"; \
  echo "$uv_sha  /tmp/uv.tar.gz" | sha256sum -c -; \
  tar -xzf /tmp/uv.tar.gz -C /usr/local/bin --strip-components=1 --no-same-owner; \
  rm -f /tmp/node.tar.xz /tmp/uv.tar.gz; \
  node --version; uv --version
# A '*' password is not locked: pubkey login must not hinge on a shadow file sshd cannot read.
RUN useradd -p '*' --uid 10001 --create-home --shell /bin/bash tenant
# charter-x402: opens and renews a lease with plain x402 calls from a Base wallet (x402-rent.mjs says how).
# The script sits beside its node_modules, which is how Node finds them; a tenant runs it by its name.
COPY x402/package.json x402/package-lock.json /opt/x402/
RUN set -eu; cd /opt/x402; \
  npm_config_cache=/tmp/npm-cache npm ci --omit=dev --ignore-scripts; \
  rm -rf /tmp/npm-cache; \
  ln -s /opt/x402/x402-rent.mjs /usr/local/bin/charter-x402
# restic (BSD-2-Clause) for charter-x402 backup and restore. In /opt, not /usr: a root home's /usr is its own old copy,
# while /opt is the image's, so a home that exists gets this when its box is next made. Python unpacks it: no bzip2 here.
ARG RESTIC_VERSION=0.20.0
RUN set -eu; arch="${TARGETARCH:-$(dpkg --print-architecture)}"; \
  case "$arch" in \
    arm64) restic_sha=1188daded239bccb5952a01d2ad33e77a0d3dc34f9d9fc1e7fdda618d44938ef ;; \
    amd64) restic_sha=0ccd9fa7885074a24603b051e01bf9bd8b5e45d6a1791e9d9887e9e9372107f7 ;; \
    *) echo "unsupported arch $arch" >&2; exit 1 ;; \
  esac; \
  base="https://github.com/restic/restic"; \
  curl -fsSLo /tmp/restic.bz2 "$base/releases/download/v${RESTIC_VERSION}/restic_${RESTIC_VERSION}_linux_${arch}.bz2"; \
  echo "$restic_sha  /tmp/restic.bz2" | sha256sum -c -; \
  python3 -c 'import bz2, shutil; shutil.copyfileobj(bz2.open("/tmp/restic.bz2"), open("/opt/x402/restic", "wb"))'; \
  chmod 755 /opt/x402/restic; \
  curl -fsSLo /opt/x402/restic.LICENSE "https://raw.githubusercontent.com/restic/restic/v${RESTIC_VERSION}/LICENSE"; \
  grep -q 'BSD 2-Clause' /opt/x402/restic.LICENSE; \
  rm -f /tmp/restic.bz2; \
  /opt/x402/restic version
COPY x402-rent.mjs home-backup.mjs /opt/x402/
RUN chmod 755 /opt/x402/x402-rent.mjs && chmod 644 /opt/x402/home-backup.mjs
COPY home.sh home-user.sh seed.sh logcap.sh sshd_config sshd_config_root /app/
ENV HOME=/home/tenant
USER tenant
CMD ["/app/home.sh"]
