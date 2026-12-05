#!/usr/bin/env bash
set -euo pipefail
lab=$(cd "$(dirname "$0")" && pwd -P)
state=${LAB_STATE_DIR:-"$lab/tmp"}
bin=${LAB_BIN_DIR:-"$lab/tmp/bin"}
mkdir -p "$state"
export LAB_STATE_DIR
LAB_STATE_DIR=$(cd "$state" && pwd -P)
export LAB_BIN_DIR
LAB_BIN_DIR=$(cd "$bin" && pwd -P)
export ALCHEMY_DIR="$LAB_STATE_DIR/alchemy-state"
for key in LAB_CONFIG LAB_DEV_ENTRY; do
  value=${!key:-}
  if [[ -n $value && $value != /* ]]; then
    export "$key=$PWD/$value"
  fi
done
cd "$lab"
case "${1:-}" in
  dev) shift; set -- dev dev.run.ts "$@" ;;
  deploy|destroy)
    if [[ ! -f "$LAB_STATE_DIR/lab.env" ]]; then
      printf 'Missing storage configuration. Start RustFS with bash store.sh serve first.\n' >&2
      exit 1
    fi
    set -a
    source "$LAB_STATE_DIR/lab.env"
    set +a
    export AWS_ENDPOINT_URL="http://127.0.0.1:${LAB_STORE_PORT:-19290}"
    command=$1
    shift
    set -- "$command" deployment.run.ts "$@"
    ;;
  *) printf 'Usage: bash run-alchemy.sh dev|deploy|destroy [options]\n' >&2; exit 2 ;;
esac
exec vp exec alchemy "$@"
