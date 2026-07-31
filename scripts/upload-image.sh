#!/bin/zsh
set -euo pipefail

APP_BINARY="$HOME/Applications/Image Uploader.app/Contents/MacOS/ImageUploader"

if [[ ! -x "$APP_BINARY" ]]; then
  echo "Image Uploader is not installed. Run scripts/install-app.sh first." >&2
  exit 1
fi

if (( $# == 0 )); then
  echo "Usage: $0 <image> [image ...]" >&2
  exit 1
fi

exec "$APP_BINARY" --upload "$@"
