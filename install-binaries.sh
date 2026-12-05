#!/usr/bin/env bash
set -euo pipefail
lab=$(cd "$(dirname "$0")" && pwd -P)
bin=${LAB_BIN_DIR:-"$lab/tmp/bin"}
mkdir -p "$bin"
bin=$(cd "$bin" && pwd -P)
if [[ "$(uname -s)/$(uname -m)" != Darwin/arm64 ]]; then
  printf 'Automatic downloads support macOS arm64 only. See README.md for manual installation.\n' >&2
  exit 1
fi
workerd_archive=workerd-darwin-arm64-1.20261203.1.tgz
rustfs_archive=rustfs-macos-aarch64-v1.0.7.zip
cd "$bin"
if [[ ! -x ./workerd ]]; then
  curl -fsS --max-time 180 "https://registry.npmjs.org/@cloudflare/workerd-darwin-arm64/-/$workerd_archive" -o "$workerd_archive"
  integrity=$(openssl dgst -sha512 -binary "$workerd_archive" | openssl base64 -A)
  if [[ "$integrity" != 'vo7FUVyEwu/LJkWQr6VKT4GrVg60LjFx0abKlrJgjmyw26tQsxqIMCmTZ/RmM7cdtsV0P3IndR6qwo5vsEuVnQ==' ]]; then
    printf 'workerd checksum does not match.\n' >&2
    exit 1
  fi
  tar -xzf "$workerd_archive" -O package/bin/workerd > ./workerd
  chmod +x ./workerd
fi
if [[ ! -x ./rustfs ]]; then
  curl -fsSL --max-time 180 "https://github.com/rustfs/rustfs/releases/download/1.0.7/$rustfs_archive" -o "$rustfs_archive"
  printf '%s  %s\n' '4b8c7cf06c9b1c640bf48efdb92f0ab6857cac2836f591f3642c81d2d2f0813f' "$rustfs_archive" | shasum -a 256 -c -
  unzip -p "$rustfs_archive" rustfs > ./rustfs
  chmod +x ./rustfs
fi
./workerd --version
./rustfs --version
