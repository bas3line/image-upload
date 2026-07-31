# Image Uploader

A private macOS uploader backed by Cloudflare Workers, R2, Durable Objects, Workflows, Queues, D1, Pipelines, Analytics Engine, and Secrets Store. Uploaded files are publicly available at unguessable URLs under `https://images.yshubham.com`.

The editable system diagram is available in [`architecture.excalidraw`](./architecture.excalidraw).

## Use It

The installed menu-bar app is at `~/Applications/Image Uploader.app`.

1. Click the photo icon in the menu bar.
2. Drop one or more images into the drop area, select **Choose Images**, or use **Clipboard**.
3. The latest public URL is copied to the clipboard automatically.

For shell usage:

```sh
./scripts/upload-image.sh ~/Desktop/image.png
```

The script prints one public URL per uploaded file.

## Supported Files

PNG, JPEG, GIF, WebP, AVIF, HEIC, HEIF, TIFF, and BMP files up to 50 MiB are accepted. File uploads preserve the original bytes. A copied bitmap without an underlying file is encoded as PNG.

SVG is intentionally rejected because publicly served SVG files can execute active content.

## Architecture

- `image-upload.yshubham.com`: authenticated upload-only Worker.
- `images.yshubham.com`: public R2 custom domain served through Cloudflare CDN.
- `yshubham-images`: dedicated R2 bucket with its `r2.dev` URL disabled.
- Checksum-scoped SQLite Durable Objects: serialize identical uploads and return the existing immutable URL without writing duplicate bytes.
- `image-uploader-catalog` Workflow: verifies R2 metadata, catalogs the object in D1, and publishes an upload event.
- `image-uploader-events`: durable Queue with `image-uploader-events-dlq` after five failed deliveries.
- `image-uploader-catalog` D1 database: queryable image metadata and event-delivery records.
- `image_uploader_events` Pipeline stream: typed upload and duplicate events emitted by the Queue consumer.
- `image_uploader_operations` Analytics Engine dataset: event counts, byte volume, content types, and delivery attempts.
- `image-uploader-analytics`: R2 destination reserved for Parquet/zstd Pipeline output.
- macOS Keychain: stores the 256-bit upload credential.
- Cloudflare Secrets Store: stores the matching reusable account-level credential.

The Worker authenticates through Secrets Store, validates the declared size and type, and reserves the checksum in a Durable Object before streaming to R2. R2 verifies the client-computed SHA-256 checksum. A successful write starts a durable Workflow; duplicate uploads return the original URL and emit a separate duplicate event. Object names contain 128 random bits and are immutable, so they can be cached for one year.

The Pipeline stream is active and receives Worker events. Its R2 Parquet sink requires a one-time interactive Cloudflare OAuth approval. Run `npx wrangler pipelines setup --name image_uploader_analytics` from `worker/` and approve the browser prompt when you want to attach the sink; choose the existing `image-uploader-analytics` bucket and `pipeline-schema.json` schema.

## Development

Validate the Worker:

```sh
cd worker
npm install
npm run check
npx wrangler deploy --dry-run
```

Apply catalog migrations before deployment:

```sh
cd worker
npx wrangler d1 migrations apply image-uploader-catalog --remote
npx wrangler deploy
```

Build and reinstall the macOS app:

```sh
./scripts/build-app.sh
./scripts/install-app.sh
```

Synchronize the existing Keychain credential with Secrets Store:

```sh
"$HOME/Applications/Image Uploader.app/Contents/MacOS/ImageUploader" \
  --sync-secret "$PWD/worker"
```

Rotate the credential without printing it:

```sh
./scripts/rotate-credential.sh
```

The app can be enabled at login from its footer toggle.

## Security Notes

- Public image URLs can be opened by anyone who receives the link.
- Bucket listing is not exposed.
- The macOS app never stores the Worker credential in a project file or user default.
- Credential synchronization and rotation pipe the value from Keychain to Wrangler over standard input; the value is never placed in command arguments.
- The upload endpoint rejects missing credentials, unknown methods, unsupported types, empty files, invalid checksums, and files over 50 MiB.
- Worker logs contain object keys, checksums, sizes, workflow IDs, and event IDs, but never credentials or image bodies.
