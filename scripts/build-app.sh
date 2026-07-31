#!/bin/zsh
set -euo pipefail

ROOT_DIR="${0:A:h:h}"
MACOS_DIR="$ROOT_DIR/macos"
APP_DIR="$ROOT_DIR/dist/Image Uploader.app"

swift build --package-path "$MACOS_DIR" -c release

rm -rf "$APP_DIR"
mkdir -p "$APP_DIR/Contents/MacOS" "$APP_DIR/Contents/Resources"
cp "$MACOS_DIR/.build/release/ImageUploader" "$APP_DIR/Contents/MacOS/ImageUploader"
cp "$MACOS_DIR/Info.plist" "$APP_DIR/Contents/Info.plist"
codesign --force --deep --sign - "$APP_DIR"

echo "$APP_DIR"
