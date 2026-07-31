import type { ReservationResult } from "./deduplicator";
import type { ImageEvent, ImageRecord } from "./types";

const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
const CACHE_CONTROL = "public, max-age=31536000, immutable, no-transform";

const IMAGE_TYPES = new Map([
  ["image/avif", "avif"],
  ["image/bmp", "bmp"],
  ["image/gif", "gif"],
  ["image/heic", "heic"],
  ["image/heif", "heif"],
  ["image/jpeg", "jpg"],
  ["image/png", "png"],
  ["image/tiff", "tiff"],
  ["image/webp", "webp"],
]);

interface UploadResult {
  checksum: string;
  duplicate: boolean;
  etag: string;
  key: string;
  size: number;
  url: string;
  workflowId: string;
}

export async function handleRequest(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  const url = new URL(request.url);

  if (request.method === "GET" && url.pathname === "/health") {
    return json({ status: "ok" }, 200);
  }

  if (url.pathname !== "/v1/images") {
    return json({ error: "Not found" }, 404);
  }

  if (request.method !== "POST") {
    return json({ error: "Method not allowed" }, 405, { Allow: "POST" });
  }

  if (!(await isAuthorized(request, await env.UPLOAD_TOKEN.get()))) {
    return json({ error: "Unauthorized" }, 401, {
      "WWW-Authenticate": 'Bearer realm="image-uploader"',
    });
  }

  const contentLength = parseContentLength(request.headers.get("Content-Length"));
  if (contentLength === null) {
    return json({ error: "A valid Content-Length header is required" }, 411);
  }
  if (contentLength === 0) {
    return json({ error: "The image is empty" }, 400);
  }
  if (contentLength > MAX_UPLOAD_BYTES) {
    return json({ error: "The image exceeds the 50 MiB limit" }, 413);
  }

  const contentType = request.headers.get("Content-Type")?.split(";", 1)[0]?.trim().toLowerCase();
  const extension = contentType ? IMAGE_TYPES.get(contentType) : undefined;
  if (!contentType || !extension) {
    return json({ error: "Unsupported image type" }, 415);
  }

  const checksum = request.headers.get("X-Content-SHA256")?.trim().toLowerCase();
  if (!checksum || !/^[a-f0-9]{64}$/.test(checksum)) {
    return json({ error: "A valid X-Content-SHA256 header is required" }, 400);
  }

  if (!request.body) {
    return json({ error: "The image body is required" }, 400);
  }

  const uploadedAt = new Date();
  const key = createObjectKey(uploadedAt, extension);
  const workflowId = `image-${checksum}`;
  const record: ImageRecord = {
    checksum,
    contentType,
    etag: "",
    key,
    size: contentLength,
    uploadedAt: uploadedAt.toISOString(),
    url: `${env.PUBLIC_BASE_URL.replace(/\/$/, "")}/${key}`,
    workflowId,
  };
  const coordinator = env.IMAGE_DEDUP.getByName(checksum);
  const reservation: ReservationResult = await coordinator.reserve(record);

  if (reservation.state === "committed") {
    const duplicateEvent = createEvent(reservation.record, true);
    ctx.waitUntil(
      env.IMAGE_EVENTS_QUEUE.send(duplicateEvent, { contentType: "json" }).catch((error) => {
        console.error({
          event: "image.duplicate_event_failed",
          checksum,
          message: error instanceof Error ? error.message : "Unknown queue error",
        });
      }),
    );
    return json(toUploadResult(reservation.record, true), 200);
  }

  if (reservation.state === "pending") {
    return json({ error: "An upload with this checksum is already in progress" }, 409, {
      "Retry-After": "5",
    });
  }

  let objectStored = false;
  let workflowStarted = false;
  try {
    const object = await env.IMAGES_BUCKET.put(key, request.body, {
      httpMetadata: {
        contentType,
        cacheControl: CACHE_CONTROL,
        contentDisposition: "inline",
      },
      customMetadata: {
        sha256: checksum,
        uploadedAt: record.uploadedAt,
      },
      sha256: checksum,
    });
    objectStored = true;

    const committedRecord = { ...record, etag: object.etag, size: object.size };
    await env.IMAGE_WORKFLOW.create({ id: workflowId, params: committedRecord });
    workflowStarted = true;

    if (!(await coordinator.commit(reservation.reservationId, committedRecord))) {
      throw new Error("The upload reservation expired before it could be committed");
    }

    console.log({ event: "image.uploaded", key, checksum, size: object.size, workflowId });
    return json(toUploadResult(committedRecord, false), 201);
  } catch (error) {
    await coordinator.release(reservation.reservationId);
    if (objectStored && !workflowStarted) {
      await env.IMAGES_BUCKET.delete(key).catch((cleanupError) => {
        console.error({
          event: "image.cleanup_failed",
          key,
          message: cleanupError instanceof Error ? cleanupError.message : "Unknown cleanup error",
        });
      });
    }
    console.error({
      event: "image.upload_failed",
      checksum,
      message: error instanceof Error ? error.message : "Unknown upload error",
    });
    return json({ error: "The image upload failed" }, 500);
  }
}

function createEvent(record: ImageRecord, duplicate: boolean): ImageEvent {
  return {
    event_id: crypto.randomUUID(),
    event_type: duplicate ? "image.duplicate" : "image.uploaded",
    image_key: record.key,
    public_url: record.url,
    content_type: record.contentType,
    checksum: record.checksum,
    size: record.size,
    uploaded_at: record.uploadedAt,
    workflow_id: record.workflowId,
    duplicate,
    attempt: 1,
  };
}

function toUploadResult(record: ImageRecord, duplicate: boolean): UploadResult {
  return {
    checksum: record.checksum,
    duplicate,
    etag: record.etag,
    key: record.key,
    size: record.size,
    url: record.url,
    workflowId: record.workflowId,
  };
}

async function isAuthorized(request: Request, expectedToken: string): Promise<boolean> {
  const authorization = request.headers.get("Authorization");
  if (!authorization?.startsWith("Bearer ")) {
    return false;
  }

  const suppliedToken = authorization.slice("Bearer ".length);
  const encoder = new TextEncoder();
  const [suppliedHash, expectedHash] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(suppliedToken)),
    crypto.subtle.digest("SHA-256", encoder.encode(expectedToken)),
  ]);

  const supplied = new Uint8Array(suppliedHash);
  const expected = new Uint8Array(expectedHash);
  let difference = 0;
  for (let index = 0; index < expected.length; index += 1) {
    difference |= supplied[index]! ^ expected[index]!;
  }
  return difference === 0;
}

function parseContentLength(value: string | null): number | null {
  if (!value || !/^\d+$/.test(value)) {
    return null;
  }
  const length = Number(value);
  return Number.isSafeInteger(length) ? length : null;
}

function createObjectKey(date: Date, extension: string): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  const identifier = encodeBase64Url(bytes);
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  return `${year}/${month}/${identifier}.${extension}`;
}

function encodeBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function json(
  body: unknown,
  status: number,
  extraHeaders: Record<string, string> = {},
): Response {
  return Response.json(body, {
    status,
    headers: {
      "Cache-Control": "no-store",
      "Content-Security-Policy": "default-src 'none'",
      "X-Content-Type-Options": "nosniff",
      ...extraHeaders,
    },
  });
}
