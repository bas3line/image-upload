#!/bin/zsh
set -euo pipefail

ROOT_DIR="${0:A:h:h}"

swift build --package-path "$ROOT_DIR/macos" -c release >/dev/null
"$ROOT_DIR/macos/.build/release/ImageUploader" --self-test-media-inputs
