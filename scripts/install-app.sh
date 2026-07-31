#!/bin/zsh
set -euo pipefail

ROOT_DIR="${0:A:h:h}"
SOURCE_APP="$ROOT_DIR/dist/Image Uploader.app"
INSTALL_DIR="$HOME/Applications"
INSTALLED_APP="$INSTALL_DIR/Image Uploader.app"

if [[ ! -d "$SOURCE_APP" ]]; then
  "$ROOT_DIR/scripts/build-app.sh" >/dev/null
fi

mkdir -p "$INSTALL_DIR"
pkill -x ImageUploader 2>/dev/null || true
rm -rf "$INSTALLED_APP"
ditto "$SOURCE_APP" "$INSTALLED_APP"
open "$INSTALLED_APP"

echo "$INSTALLED_APP"
