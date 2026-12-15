#!/usr/bin/env bash
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
stage="${1:-native-dist}"
case "$(uname -m)" in
  x86_64)
    image="quay.io/pypa/manylinux_2_28_x86_64@sha256:a68affc83eb85ea2d53c3ae9a72166148da53633b0a0e78b09b4ada08d958f5e"
    ;;
  aarch64|arm64)
    image="quay.io/pypa/manylinux_2_28_aarch64@sha256:daedec8eee37001857cff8e048a301ccb6b70ac8e3c7200b6c431a8748028e96"
    ;;
  *)
    echo "unsupported Linux architecture: $(uname -m)" >&2
    exit 1
    ;;
esac
node_version="${IPYNB_NODE_HEADERS_VERSION:-v20.19.0}"
docker run --rm \
  -e HOST_UID="$(id -u)" \
  -e HOST_GID="$(id -g)" \
  -e STAGE="$stage" \
  -e NODE_VERSION="$node_version" \
  -v "$root:/workspace" \
  -w /workspace \
  "$image" \
  bash -lc '
    set -euo pipefail
    arch="$(uname -m)"
    case "$arch" in
      x86_64) node_arch=x64 ;;
      aarch64|arm64) node_arch=arm64 ;;
      *) echo "unsupported container architecture: $arch" >&2; exit 1 ;;
    esac
    case "$NODE_VERSION:$node_arch" in
      v20.19.0:x64)
        node_sha256="8a4dbcdd8bccef3132d21e8543940557e55dcf44f00f0a99ba8a062f4552e722"
        ;;
      v20.19.0:arm64)
        node_sha256="618e4294602b78e97118a39050116b70d088b16197cd3819bba1fc18b473dfc4"
        ;;
      *)
        echo "unsupported Node headers version/arch: $NODE_VERSION/$node_arch" >&2
        exit 1
        ;;
    esac
    mkdir -p /tmp/node
    curl -fsSL -o /tmp/node.tar.gz "https://nodejs.org/dist/$NODE_VERSION/node-$NODE_VERSION-linux-$node_arch.tar.gz"
    echo "$node_sha256  /tmp/node.tar.gz" | sha256sum -c -
    tar -xzf /tmp/node.tar.gz -C /tmp/node --strip-components=1
    rm -f /tmp/node.tar.gz
    export PATH="/tmp/node/bin:$PATH"
    node scripts/build-native.mjs --stage "$STAGE"
    chown -R "$HOST_UID:$HOST_GID" native/build "$STAGE"
  '
