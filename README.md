# Image Uploader

A private macOS image and video uploader backed by Cloudflare Workers, R2, Durable Objects, Workflows, Queues, D1, Pipelines, Analytics Engine, and Secrets Store. Uploaded files are publicly available at unguessable URLs under `https://images.yshubham.com`.

The editable system diagram is available in [`architecture.excalidraw`](./architecture.excalidraw).

```mermaid
flowchart LR
    Finder[Finder / Desktop] -->|drag images or videos| App[macOS floating drop panel]
    Keychain[macOS Keychain] -->|bearer token| App

    App -->|files up to 95 MiB| API[Cloudflare Worker API]
    App -->|10 MiB multipart chunks| API

    subgraph Cloudflare
        API -->|authenticate| Secrets[Secrets Store]
        API -->|reserve SHA-256| DO[SQLite Durable Object]
        DO -->|deduplicated upload| R2[(R2 media bucket)]
        DO -. 24-hour recovery alarms .-> R2
        R2 --> CDN[Public custom-domain CDN]
        R2 -->|verify metadata| Workflow[Workflow]
        Workflow --> D1[(D1 media catalog)]
        Workflow --> Queue[Queue]
        Queue --> Consumer[Queue consumer]
        Queue -. 5 failed deliveries .-> DLQ[Dead-letter queue]
        Consumer --> AE[Analytics Engine]
        Consumer --> Stream[Pipelines typed stream]
        Stream --> Transform[Pipelines SQL]
        Transform --> Sink[Parquet + zstd R2 sink]
        Sink --> Lake[(Analytics R2 bucket)]
    end

    CDN -->|immutable public URL| App
```

## Use It

The installed menu-bar app is at `~/Applications/Image Uploader.app`.

1. Click the photo icon in the menu bar to open the floating drop window.
2. Switch to Finder or the desktop and drag one or more images or videos into the drop area. The window remains visible while Finder is active.
3. Alternatively, select **Choose Images** or use **Clipboard**.
4. The latest public URL is copied to the clipboard automatically.

For shell usage:

```sh
./scripts/upload-image.sh ~/Desktop/image.png
```

The script prints one public URL per uploaded file.

## Supported Files

PNG, JPEG, GIF, WebP, AVIF, HEIC, HEIF, TIFF, BMP, MP4, MOV, M4V, WebM, and MKV files up to 5 GiB are accepted. File uploads preserve the original bytes. Files above 95 MiB use R2 multipart uploads with independently retried 10 MiB chunks. A copied bitmap without an underlying file is encoded as PNG.

SVG is intentionally rejected because publicly served SVG files can execute active content.

## Architecture

- `image-upload.yshubham.com`: authenticated upload-only Worker.
- `images.yshubham.com`: public R2 custom domain served through Cloudflare CDN.
- `yshubham-images`: dedicated image/video R2 bucket with its `r2.dev` URL disabled.
- Checksum-scoped SQLite Durable Objects: serialize identical uploads and return the existing immutable URL without writing duplicate bytes.
- `image-uploader-catalog` Workflow: verifies R2 metadata, catalogs image/video objects in D1, and publishes an upload event.
- `image-uploader-events`: durable Queue with `image-uploader-events-dlq` after five failed deliveries.
- `image-uploader-catalog` D1 database: queryable media metadata and event-delivery records.
- `image_uploader_events` Pipeline stream: typed upload and duplicate events emitted by the Queue consumer.
- `image_uploader_operations` Analytics Engine dataset: event counts, byte volume, content types, and delivery attempts.
- `image_uploader_analytics`: active SQL Pipeline connecting the typed stream to the sink.
- `image_uploader_analytics_sink`: active Parquet/zstd sink with daily partitions and 60-second or 10 MB rolls.
- `image-uploader-analytics`: R2 destination containing the analytics files under `events/`.
- macOS Keychain: stores the 256-bit upload credential.
- Cloudflare Secrets Store: stores the matching reusable account-level credential.

The Worker authenticates through Secrets Store, validates the declared size and type, and reserves the checksum in a Durable Object before writing to R2. Small files stream in one request with R2 SHA-256 verification. Large files use an immutable local snapshot, checksum-bound multipart sessions, per-part SHA-256 verification, independently retryable chunks, server-side completion, and final object-size verification. Durable Object alarms reconcile ambiguous writes, abandoned multipart sessions, and interrupted Workflow starts. A successful write starts a durable Workflow; duplicate uploads return the original URL and emit a separate duplicate event. Object names contain 128 random bits and are immutable, so they can be cached for one year.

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

Validate drag-provider decoding and media type detection without accessing Keychain:

```sh
./scripts/test-media-inputs.sh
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
- The upload API rejects missing credentials, unknown methods, unsupported types, empty files, invalid checksums, invalid multipart sessions, malformed part lists, and files over 5 GiB.
- Worker logs contain object keys, checksums, sizes, workflow IDs, and event IDs, but never credentials or image bodies.
