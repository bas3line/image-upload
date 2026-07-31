import type { ImageDeduplicator, ReservationResult } from "./deduplicator";
import type { MediaEvent, MediaKind, MediaRecord } from "./types";

const MAX_SINGLE_UPLOAD_BYTES = 95 * 1024 * 1024;
const MAX_MEDIA_BYTES = 5 * 1024 * 1024 * 1024;
const MULTIPART_PART_BYTES = 10 * 1024 * 1024;
const MAX_MULTIPART_PARTS = Math.ceil(MAX_MEDIA_BYTES / MULTIPART_PART_BYTES);
const CACHE_CONTROL = "public, max-age=31536000, immutable, no-transform";

const MEDIA_TYPES = new Map<string, { extension: string; kind: MediaKind }>([
  ["image/avif", { extension: "avif", kind: "image" }],
  ["image/bmp", { extension: "bmp", kind: "image" }],
  ["image/gif", { extension: "gif", kind: "image" }],
  ["image/heic", { extension: "heic", kind: "image" }],
  ["image/heif", { extension: "heif", kind: "image" }],
  ["image/jpeg", { extension: "jpg", kind: "image" }],
  ["image/png", { extension: "png", kind: "image" }],
  ["image/tiff", { extension: "tiff", kind: "image" }],
  ["image/webp", { extension: "webp", kind: "image" }],
  ["video/mp4", { extension: "mp4", kind: "video" }],
  ["video/quicktime", { extension: "mov", kind: "video" }],
  ["video/x-m4v", { extension: "m4v", kind: "video" }],
  ["video/webm", { extension: "webm", kind: "video" }],
  ["video/x-matroska", { extension: "mkv", kind: "video" }],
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

interface MultipartCreateBody {
  checksum: string;
  contentType: string;
  size: number;
}

interface MultipartCompleteBody {
  checksum: string;
  reservationId: string;
  uploadId: string;
  parts: R2UploadedPart[];
}

type Coordinator = DurableObjectStub<ImageDeduplicator>;
type StoredObjectLookup =
  | { state: "found"; object: R2Object }
  | { state: "absent" }
  | { state: "mismatch"; object: R2Object }
  | { state: "error"; error: unknown };

export async function handleRequest(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  const url = new URL(request.url);

  if (request.method === "GET" && url.pathname === "/health") {
    return json({ status: "ok" }, 200);
  }

  const isUploadPath = url.pathname === "/v1/media" || url.pathname === "/v1/images";
  const isMultipartPath = url.pathname.startsWith("/v1/media/multipart/");
  if (!isUploadPath && !isMultipartPath) {
    return json({ error: "Not found" }, 404);
  }

  if (!(await isAuthorized(request, await env.UPLOAD_TOKEN.get()))) {
    return json({ error: "Unauthorized" }, 401, {
      "WWW-Authenticate": 'Bearer realm="media-uploader"',
    });
  }

  if (isUploadPath) {
    return request.method === "POST"
      ? handleSingleUpload(request, env, ctx)
      : json({ error: "Method not allowed" }, 405, { Allow: "POST" });
  }

  switch (`${request.method} ${url.pathname}`) {
    case "POST /v1/media/multipart/create":
      return createMultipartUpload(request, env, ctx);
    case "PUT /v1/media/multipart/part":
      return uploadMultipartPart(request, env, url);
    case "POST /v1/media/multipart/complete":
      return completeMultipartUpload(request, env);
    case "POST /v1/media/multipart/abort":
      return abortMultipartUpload(request, env);
    default:
      return json({ error: "Not found" }, 404);
  }
}

async function handleSingleUpload(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const contentLength = parseContentLength(request.headers.get("Content-Length"));
  if (contentLength === null) {
    return json({ error: "A valid Content-Length header is required" }, 411);
  }
  if (contentLength === 0) {
    return json({ error: "The media file is empty" }, 400);
  }
  if (contentLength > MAX_SINGLE_UPLOAD_BYTES) {
    return json({
      error: "Files over 95 MiB must use the multipart upload endpoint",
      multipartRequired: true,
      partSize: MULTIPART_PART_BYTES,
    }, 413);
  }

  const parsedType = parseMediaType(request.headers.get("Content-Type"));
  if (!parsedType) {
    return json({ error: "Unsupported image or video type" }, 415);
  }
  const checksum = parseChecksum(request.headers.get("X-Content-SHA256"));
  if (!checksum) {
    return json({ error: "A valid X-Content-SHA256 header is required" }, 400);
  }
  if (!request.body) {
    return json({ error: "The media body is required" }, 400);
  }

  const record = createRecord(env, checksum, parsedType.contentType, parsedType.extension, parsedType.kind, contentLength);
  const coordinator = env.IMAGE_DEDUP.getByName(checksum);
  const reservation = await coordinator.reserve(record);
  const existing = handleReservation(reservation, env, ctx);
  if (existing) {
    return existing;
  }
  if (reservation.state !== "reserved") {
    return json({ error: "An upload with this checksum is already in progress" }, 409, { "Retry-After": "5" });
  }

  let object: R2Object;
  try {
    object = await env.IMAGES_BUCKET.put(record.key, request.body, {
      httpMetadata: mediaHttpMetadata(record.contentType),
      customMetadata: mediaCustomMetadata(record),
      sha256: checksum,
    });
  } catch (error) {
    const recovery = await findStoredObject(env, record);
    if (recovery.state === "found") {
      object = recovery.object;
    } else if (recovery.state === "absent") {
      await coordinator.release(reservation.reservationId);
      return uploadFailure(error, checksum);
    } else if (recovery.state === "mismatch") {
      const deleted = await deleteFailedObject(env, recovery.object.key);
      if (deleted) {
        await coordinator.release(reservation.reservationId);
      }
      return uploadFailure(error, checksum);
    } else {
      return uploadFailure(recovery.error, checksum);
    }
  }
  return finalizeStoredObject(env, coordinator, reservation.reservationId, record, object, false);
}

async function createMultipartUpload(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const body = await readJson<MultipartCreateBody>(request);
  if (!body) {
    return json({ error: "Invalid multipart upload metadata" }, 400);
  }
  const checksum = parseChecksum(body.checksum);
  const parsedType = parseMediaType(body.contentType);
  if (!checksum || !parsedType || !Number.isSafeInteger(body.size) || body.size <= MAX_SINGLE_UPLOAD_BYTES) {
    return json({ error: "Invalid multipart upload metadata" }, 400);
  }
  if (body.size > MAX_MEDIA_BYTES) {
    return json({ error: "The media file exceeds the 5 GiB limit" }, 413);
  }

  const record = createRecord(env, checksum, parsedType.contentType, parsedType.extension, parsedType.kind, body.size);
  const coordinator = env.IMAGE_DEDUP.getByName(checksum);
  const reservation = await coordinator.reserve(record);
  const existing = handleReservation(reservation, env, ctx);
  if (existing) {
    return existing;
  }
  if (reservation.state !== "reserved") {
    return json({ error: "An upload with this checksum is already in progress" }, 409, { "Retry-After": "5" });
  }

  let upload: R2MultipartUpload;
  try {
    upload = await env.IMAGES_BUCKET.createMultipartUpload(record.key, {
      httpMetadata: mediaHttpMetadata(record.contentType),
      customMetadata: mediaCustomMetadata(record),
    });
  } catch (error) {
    await coordinator.release(reservation.reservationId);
    return uploadFailure(error, checksum);
  }

  try {
    if (!(await coordinator.attachMultipart(reservation.reservationId, upload.uploadId))) {
      throw new Error("Could not attach the multipart upload to its reservation");
    }
    return json({
      checksum,
      duplicate: false,
      key: record.key,
      partSize: MULTIPART_PART_BYTES,
      reservationId: reservation.reservationId,
      uploadId: upload.uploadId,
    }, 201);
  } catch (error) {
    try {
      await upload.abort();
      await coordinator.release(reservation.reservationId);
    } catch (abortError) {
      console.error({
        event: "media.multipart_attach_cleanup_failed",
        checksum,
        message: abortError instanceof Error ? abortError.message : "Unknown abort error",
      });
    }
    return uploadFailure(error, checksum);
  }
}

async function uploadMultipartPart(request: Request, env: Env, url: URL): Promise<Response> {
  const session = parseMultipartSession(url.searchParams);
  const partNumber = Number(url.searchParams.get("partNumber"));
  const contentLength = parseContentLength(request.headers.get("Content-Length"));
  const expectedPartChecksum = parseChecksum(request.headers.get("X-Part-SHA256"));
  if (
    !session ||
    !Number.isInteger(partNumber) ||
    partNumber < 1 ||
    partNumber > MAX_MULTIPART_PARTS ||
    contentLength === null ||
    contentLength < 1 ||
    contentLength > MULTIPART_PART_BYTES ||
    !expectedPartChecksum ||
    !request.body
  ) {
    return json({ error: "Invalid multipart part request" }, 400);
  }

  const coordinator = env.IMAGE_DEDUP.getByName(session.checksum);
  const record = await coordinator.getMultipart(session.reservationId, session.uploadId);
  if (!record) {
    return json({ error: "Multipart upload session not found" }, 404);
  }

  try {
    const bytes = await request.arrayBuffer();
    const actualPartChecksum = encodeHex(await crypto.subtle.digest("SHA-256", bytes));
    if (actualPartChecksum !== expectedPartChecksum) {
      return json({ error: "The multipart chunk checksum did not match" }, 400);
    }
    const upload = env.IMAGES_BUCKET.resumeMultipartUpload(record.key, session.uploadId);
    const part = await upload.uploadPart(partNumber, bytes);
    return json(part, 200);
  } catch (error) {
    return uploadFailure(error, session.checksum);
  }
}

async function completeMultipartUpload(request: Request, env: Env): Promise<Response> {
  const body = await readJson<MultipartCompleteBody>(request);
  const checksum = body ? parseChecksum(body.checksum) : null;
  if (!body || !checksum || !isValidParts(body.parts)) {
    return json({ error: "Invalid multipart completion request" }, 400);
  }

  const coordinator = env.IMAGE_DEDUP.getByName(checksum);
  const record = await coordinator.getMultipart(body.reservationId, body.uploadId);
  if (!record || body.parts.length !== Math.ceil(record.size / MULTIPART_PART_BYTES)) {
    return json({ error: "Multipart upload session not found or incomplete" }, 404);
  }

  const upload = env.IMAGES_BUCKET.resumeMultipartUpload(record.key, body.uploadId);
  let object: R2Object;
  try {
    object = await upload.complete([...body.parts].sort((a, b) => a.partNumber - b.partNumber));
  } catch (error) {
    const recovery = await findStoredObject(env, record);
    if (recovery.state === "found") {
      object = recovery.object;
    } else if (recovery.state === "absent") {
      try {
        await upload.abort();
        await coordinator.release(body.reservationId);
      } catch (abortError) {
        console.error({
          event: "media.multipart_completion_cleanup_failed",
          checksum,
          message: abortError instanceof Error ? abortError.message : "Unknown abort error",
        });
      }
      return uploadFailure(error, checksum);
    } else if (recovery.state === "mismatch") {
      const deleted = await deleteFailedObject(env, recovery.object.key);
      if (deleted) {
        await coordinator.release(body.reservationId);
      }
      return uploadFailure(error, checksum);
    } else {
      return uploadFailure(recovery.error, checksum);
    }
  }
  return finalizeStoredObject(env, coordinator, body.reservationId, record, object, true);
}

async function abortMultipartUpload(request: Request, env: Env): Promise<Response> {
  const body = await readJson<Omit<MultipartCompleteBody, "parts">>(request);
  const checksum = body ? parseChecksum(body.checksum) : null;
  if (!body || !checksum) {
    return json({ error: "Invalid multipart abort request" }, 400);
  }
  const coordinator = env.IMAGE_DEDUP.getByName(checksum);
  const record = await coordinator.getMultipart(body.reservationId, body.uploadId);
  if (!record) {
    return new Response(null, { status: 204 });
  }
  try {
    await env.IMAGES_BUCKET.resumeMultipartUpload(record.key, body.uploadId).abort();
    await coordinator.release(body.reservationId);
    return new Response(null, { status: 204 });
  } catch (error) {
    if (isMissingMultipartUpload(error)) {
      await coordinator.release(body.reservationId);
      return new Response(null, { status: 204 });
    }
    return uploadFailure(error, checksum);
  }
}

function handleReservation(
  reservation: ReservationResult,
  env: Env,
  ctx: ExecutionContext,
): Response | null {
  if (reservation.state === "committed") {
    const duplicateEvent = createEvent(reservation.record, true);
    ctx.waitUntil(
      env.IMAGE_EVENTS_QUEUE.send(duplicateEvent, { contentType: "json" }).catch((error) => {
        console.error({
          event: `${reservation.record.mediaKind}.duplicate_event_failed`,
          checksum: reservation.record.checksum,
          message: error instanceof Error ? error.message : "Unknown queue error",
        });
      }),
    );
    return json(toUploadResult(reservation.record, true), 200);
  }
  return null;
}

function createEvent(record: MediaRecord, duplicate: boolean): MediaEvent {
  return {
    event_id: crypto.randomUUID(),
    event_type: `${record.mediaKind}.${duplicate ? "duplicate" : "uploaded"}`,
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

function createRecord(
  env: Env,
  checksum: string,
  contentType: string,
  extension: string,
  mediaKind: MediaKind,
  size: number,
): MediaRecord {
  const uploadedAt = new Date();
  const key = createObjectKey(uploadedAt, extension);
  const objectId = key.split("/").at(-1)!.split(".", 1)[0]!;
  return {
    checksum,
    contentType,
    etag: "",
    key,
    mediaKind,
    size,
    uploadedAt: uploadedAt.toISOString(),
    url: `${env.PUBLIC_BASE_URL.replace(/\/$/, "")}/${key}`,
    workflowId: `media-${checksum.slice(0, 16)}-${objectId}`,
  };
}

function parseMediaType(value: unknown): { contentType: string; extension: string; kind: MediaKind } | null {
  if (typeof value !== "string") {
    return null;
  }
  const contentType = value.split(";", 1)[0]?.trim().toLowerCase();
  if (!contentType) {
    return null;
  }
  const media = MEDIA_TYPES.get(contentType);
  return media ? { contentType, ...media } : null;
}

function parseChecksum(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const checksum = value.trim().toLowerCase();
  return checksum && /^[a-f0-9]{64}$/.test(checksum) ? checksum : null;
}

function parseMultipartSession(searchParams: URLSearchParams): {
  checksum: string;
  reservationId: string;
  uploadId: string;
} | null {
  const checksum = parseChecksum(searchParams.get("checksum"));
  const reservationId = searchParams.get("reservationId")?.trim();
  const uploadId = searchParams.get("uploadId")?.trim();
  return checksum && reservationId && uploadId ? { checksum, reservationId, uploadId } : null;
}

function isValidParts(parts: R2UploadedPart[]): boolean {
  if (!Array.isArray(parts) || parts.length < 2 || parts.length > MAX_MULTIPART_PARTS) {
    return false;
  }
  const numbers = new Set<number>();
  for (const part of parts) {
    if (
      !part ||
      !Number.isInteger(part.partNumber) ||
      part.partNumber < 1 ||
      part.partNumber > MAX_MULTIPART_PARTS ||
      typeof part.etag !== "string" ||
      part.etag.length < 1 ||
      numbers.has(part.partNumber)
    ) {
      return false;
    }
    numbers.add(part.partNumber);
  }
  return [...numbers].sort((a, b) => a - b).every((partNumber, index) => partNumber === index + 1);
}

async function readJson<T>(request: Request): Promise<T | null> {
  try {
    return await request.json<T>();
  } catch {
    return null;
  }
}

function mediaHttpMetadata(contentType: string): R2HTTPMetadata {
  return { contentType, cacheControl: CACHE_CONTROL, contentDisposition: "inline" };
}

function mediaCustomMetadata(record: MediaRecord): Record<string, string> {
  return { sha256: record.checksum, uploadedAt: record.uploadedAt, mediaKind: record.mediaKind };
}

function toUploadResult(record: MediaRecord, duplicate: boolean): UploadResult {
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

async function finalizeStoredObject(
  env: Env,
  coordinator: Coordinator,
  reservationId: string,
  record: MediaRecord,
  object: R2Object,
  multipart: boolean,
): Promise<Response> {
  if (!matchesRecord(object, record)) {
    const deleted = await deleteFailedObject(env, record.key);
    if (deleted) {
      await coordinator.release(reservationId);
    }
    return uploadFailure(new Error("Stored object metadata did not match the reservation"), record.checksum);
  }

  const committedRecord = { ...record, etag: object.etag, size: object.size };
  try {
    await ensureWorkflow(env, committedRecord);
  } catch (error) {
    const deleted = await deleteFailedObject(env, record.key);
    if (deleted) {
      await coordinator.release(reservationId);
    }
    return uploadFailure(error, record.checksum);
  }

  try {
    if (!(await coordinator.commit(reservationId, committedRecord))) {
      throw new Error("The upload reservation could not be committed");
    }
  } catch (error) {
    return uploadFailure(error, record.checksum);
  }

  logUpload(committedRecord, multipart);
  return json(toUploadResult(committedRecord, false), 201);
}

async function ensureWorkflow(env: Env, record: MediaRecord): Promise<void> {
  try {
    await env.IMAGE_WORKFLOW.create({ id: record.workflowId, params: record });
  } catch (createError) {
    try {
      const existing = await env.IMAGE_WORKFLOW.get(record.workflowId);
      const status = await existing.status();
      if (status.status === "errored" || status.status === "terminated") {
        await existing.restart();
        return;
      }
      if (status.status !== "unknown") {
        return;
      }
    } catch {
      // Preserve the original create error below.
    }
    throw createError;
  }
}

async function findStoredObject(env: Env, record: MediaRecord): Promise<StoredObjectLookup> {
  try {
    const object = await env.IMAGES_BUCKET.head(record.key);
    if (!object) {
      return { state: "absent" };
    }
    return matchesRecord(object, record)
      ? { state: "found", object }
      : { state: "mismatch", object };
  } catch (error) {
    console.error({
      event: "media.recovery_head_failed",
      key: record.key,
      message: error instanceof Error ? error.message : "Unknown R2 head error",
    });
    return { state: "error", error };
  }
}

function matchesRecord(object: R2Object, record: MediaRecord): boolean {
  const storedKind =
    object.customMetadata?.mediaKind ?? (record.contentType.startsWith("video/") ? "video" : "image");
  return (
    object.size === record.size &&
    object.customMetadata?.sha256 === record.checksum &&
    storedKind === record.mediaKind
  );
}

async function deleteFailedObject(env: Env, key: string): Promise<boolean> {
  try {
    await env.IMAGES_BUCKET.delete(key);
    return true;
  } catch (error) {
    console.error({
      event: "media.cleanup_failed",
      key,
      message: error instanceof Error ? error.message : "Unknown cleanup error",
    });
    return false;
  }
}

function logUpload(record: MediaRecord, multipart: boolean): void {
  console.log({
    event: `${record.mediaKind}.uploaded`,
    key: record.key,
    checksum: record.checksum,
    size: record.size,
    workflowId: record.workflowId,
    multipart,
  });
}

function uploadFailure(error: unknown, checksum: string): Response {
  console.error({
    event: "media.upload_failed",
    checksum,
    message: error instanceof Error ? error.message : "Unknown upload error",
  });
  return json({ error: "The media upload failed" }, 500);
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

function encodeHex(buffer: ArrayBuffer): string {
  return [...new Uint8Array(buffer)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function isMissingMultipartUpload(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }
  const candidate = error as { code?: unknown; message?: unknown; status?: unknown };
  const code = typeof candidate.code === "string" ? candidate.code.toLowerCase() : "";
  const message = typeof candidate.message === "string" ? candidate.message.toLowerCase() : "";
  return (
    candidate.status === 404 ||
    code === "nosuchupload" ||
    message.includes("no such upload") ||
    message.includes("multipart upload does not exist") ||
    message.includes("multipart upload not found")
  );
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
