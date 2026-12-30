# Default Pi Apple Container sandbox image.
# See DESIGN.md ("Default sandbox image" and "Guest user model") and CON-06.
FROM ubuntu:26.04

ARG UV_VERSION=0.14.0

ENV DEBIAN_FRONTEND=noninteractive

SHELL ["/bin/bash", "-o", "pipefail", "-c"]

RUN apt-get update \
 && apt-get -y --no-install-recommends upgrade \
 && apt-get install -y --no-install-recommends \
      bash \
      build-essential \
      ca-certificates \
      cargo \
      curl \
      fd-find \
      file \
      git \
      golang-go \
      jq \
      less \
      libssl-dev \
      pkg-config \
      python3 \
      python3-venv \
      ripgrep \
      rustc \
      sudo \
      unzip \
      xz-utils \
 && rm -rf /var/lib/apt/lists/* \
 && ln -s /usr/bin/fdfind /usr/local/bin/fd

RUN set -eux; \
    arch="$(dpkg --print-architecture)"; \
    case "$arch" in \
      arm64) uv_arch="aarch64-unknown-linux-gnu" ;; \
      amd64) uv_arch="x86_64-unknown-linux-gnu" ;; \
      *) echo "Unsupported architecture: $arch" >&2; exit 1 ;; \
    esac; \
    base="https://github.com/astral-sh/uv/releases/download/${UV_VERSION}"; \
    curl -fsSL -o /tmp/uv.tar.gz "${base}/uv-${uv_arch}.tar.gz"; \
    curl -fsSL -o /tmp/uv.tar.gz.sha256 "${base}/uv-${uv_arch}.tar.gz.sha256"; \
    expected="$(awk '{print $1}' /tmp/uv.tar.gz.sha256)"; \
    echo "${expected}  /tmp/uv.tar.gz" | sha256sum -c -; \
    tar -xzf /tmp/uv.tar.gz -C /tmp; \
    install -m 0755 "/tmp/uv-${uv_arch}/uv" /usr/local/bin/uv; \
    install -m 0755 "/tmp/uv-${uv_arch}/uvx" /usr/local/bin/uvx; \
    rm -rf /tmp/uv.tar.gz /tmp/uv.tar.gz.sha256 "/tmp/uv-${uv_arch}"

RUN useradd --create-home --shell /bin/bash --user-group dev \
 && echo 'dev ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/dev \
 && chmod 0440 /etc/sudoers.d/dev \
 && install -d -o dev -g dev /workspace

ENV PATH="/home/dev/.cargo/bin:/home/dev/go/bin:/home/dev/.local/bin:${PATH}"

USER dev
WORKDIR /workspace
