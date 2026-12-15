#!/usr/bin/env bash
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
stage="${1:-native-dist}"
case "$(uname -m)" in
  x86_64) image="quay.io/pypa/manylinux_2_28_x86_64" ;;
  aarch64|arm64) image="quay.io/pypa/manylinux_2_28_aarch64" ;;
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
    mkdir -p /tmp/node
    curl -fsSL "https://nodejs.org/dist/$NODE_VERSION/node-$NODE_VERSION-linux-$node_arch.tar.gz" \
      | tar -xz -C /tmp/node --strip-components=1
    export PATH="/tmp/node/bin:$PATH"
    node scripts/build-native.mjs --stage "$STAGE"
    chown -R "$HOST_UID:$HOST_GID" native/build "$STAGE"
  '
