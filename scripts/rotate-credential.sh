#!/bin/zsh
set -euo pipefail

ROOT_DIR="${0:A:h:h}"
APP_BINARY="$HOME/Applications/Image Uploader.app/Contents/MacOS/ImageUploader"

if [[ ! -x "$APP_BINARY" ]]; then
  echo "Image Uploader is not installed. Run scripts/install-app.sh first." >&2
  exit 1
fi

exec "$APP_BINARY" --rotate-secret "$ROOT_DIR/worker"
