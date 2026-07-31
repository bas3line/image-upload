import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { consumeMediaEvents } from "../src/event-consumer";
import { handleRequest } from "../src/handler";
import type { MediaEvent, MediaRecord } from "../src/types";

const TOKEN = "a".repeat(64);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const CHECKSUM = createHash("sha256").update(PNG).digest("hex");
const LARGE_SIZE = 100 * 1024 * 1024;

function mediaRecord(overrides: Partial<MediaRecord> = {}): MediaRecord {
  return {
    checksum: CHECKSUM,
    contentType: "image/png",
    etag: "existing-etag",
    key: "2026/07/existing.png",
    mediaKind: "image",
    size: PNG.byteLength,
    uploadedAt: "2026-07-31T00:00:00.000Z",
    url: "https://images.yshubham.com/2026/07/existing.png",
    workflowId: `media-${CHECKSUM}`,
    ...overrides,
  };
}

function createEnvironment(reservation?: { state: "committed"; record: MediaRecord }) {
  const put = vi.fn(async (
    key: string,
    value: ReadableStream | null,
    options: { customMetadata?: Record<string, string> },
  ) => {
    const bytes = value ? new Uint8Array(await new Response(value).arrayBuffer()) : new Uint8Array();
    return { key, size: bytes.byteLength, etag: "test-etag", customMetadata: options.customMetadata };
  });
  const reserve = vi.fn(async () => reservation ?? { state: "reserved", reservationId: "reservation" });
  const commit = vi.fn(async () => true);
  const release = vi.fn(async () => undefined);
  const attachMultipart = vi.fn(async () => true);
  const getMultipart = vi.fn(async () => mediaRecord({
    contentType: "video/mp4",
    key: "2026/07/video.mp4",
    mediaKind: "video",
    size: LARGE_SIZE,
    url: "https://images.yshubham.com/2026/07/video.mp4",
  }));
  const send = vi.fn(async () => undefined);
  const create = vi.fn(async () => ({ id: `media-${CHECKSUM}` }));
  const get = vi.fn(async () => ({ status: vi.fn(async () => ({ status: "running" })) }));
  const uploadPart = vi.fn(async (partNumber: number) => ({ partNumber, etag: `part-${partNumber}` }));
  const complete = vi.fn(async () => ({
    key: "2026/07/video.mp4",
    size: LARGE_SIZE,
    etag: "multipart-etag",
    customMetadata: { sha256: CHECKSUM, mediaKind: "video" },
  }));
  const abort = vi.fn(async () => undefined);
  const createMultipartUpload = vi.fn(async () => ({
    key: "2026/07/video.mp4",
    uploadId: "upload-id",
    abort,
  }));
  const resumeMultipartUpload = vi.fn(() => ({ uploadPart, complete, abort }));
  const head = vi.fn(async () => null as null | Record<string, unknown>);

  const env = {
    IMAGES_BUCKET: {
      put,
      head,
      delete: vi.fn(async () => undefined),
      createMultipartUpload,
      resumeMultipartUpload,
    },
    IMAGE_DEDUP: {
      getByName: vi.fn(() => ({ reserve, commit, release, attachMultipart, getMultipart })),
    },
    IMAGE_EVENTS_QUEUE: { send },
    IMAGE_WORKFLOW: { create, get },
    PUBLIC_BASE_URL: "https://images.yshubham.com",
    UPLOAD_TOKEN: { get: vi.fn(async () => TOKEN) },
  };
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil: (promise: Promise<unknown>) => pending.push(promise) };

  return {
    env: env as unknown as Env,
    ctx: ctx as ExecutionContext,
    pending,
    put,
    reserve,
    commit,
    release,
    attachMultipart,
    getMultipart,
    send,
    create,
    createMultipartUpload,
    resumeMultipartUpload,
    uploadPart,
    complete,
    abort,
    head,
  };
}

function uploadRequest(overrides: HeadersInit = {}, body: BodyInit | null = PNG): Request {
  const headers = new Headers({
    Authorization: `Bearer ${TOKEN}`,
    "Content-Length": String(PNG.byteLength),
    "Content-Type": "image/png",
    "X-Content-SHA256": CHECKSUM,
  });
  new Headers(overrides).forEach((value, key) => headers.set(key, value));

  return new Request("https://image-upload.yshubham.com/v1/media", {
    method: "POST",
    headers,
    body,
    duplex: "half",
  } as RequestInit);
}

function jsonRequest(path: string, body: unknown, method = "POST"): Request {
  return new Request(`https://image-upload.yshubham.com${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

describe("media upload API", () => {
  it("returns its health without reading the secret", async () => {
    const { env, ctx } = createEnvironment();
    const response = await handleRequest(
      new Request("https://image-upload.yshubham.com/health"),
      env,
      ctx,
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ status: "ok" });
    expect(env.UPLOAD_TOKEN.get).not.toHaveBeenCalled();
  });

  it("rejects unauthenticated uploads", async () => {
    const { env, ctx, put } = createEnvironment();
    const response = await handleRequest(uploadRequest({ Authorization: "" }), env, ctx);

    expect(response.status).toBe(401);
    expect(put).not.toHaveBeenCalled();
  });

  it("rejects active-content image types", async () => {
    const { env, ctx, put } = createEnvironment();
    const response = await handleRequest(
      uploadRequest({ "Content-Type": "image/svg+xml" }),
      env,
      ctx,
    );

    expect(response.status).toBe(415);
    expect(put).not.toHaveBeenCalled();
  });

  it("requires multipart upload above 95 MiB", async () => {
    const { env, ctx, put } = createEnvironment();
    const response = await handleRequest(
      uploadRequest({ "Content-Length": String(95 * 1024 * 1024 + 1) }),
      env,
      ctx,
    );

    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toMatchObject({ multipartRequired: true });
    expect(put).not.toHaveBeenCalled();
  });

  it("stores, starts a workflow, and commits an authenticated image", async () => {
    const { env, ctx, put, commit, create } = createEnvironment();
    const response = await handleRequest(uploadRequest(), env, ctx);
    const result = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(201);
    expect(result.url).toMatch(
      /^https:\/\/images\.yshubham\.com\/\d{4}\/\d{2}\/[A-Za-z0-9_-]{22}\.png$/,
    );
    expect(result).toMatchObject({ checksum: CHECKSUM, duplicate: false, size: PNG.byteLength });
    expect(put).toHaveBeenCalledOnce();
    expect(create).toHaveBeenCalledOnce();
    expect(commit).toHaveBeenCalledOnce();

    const [key, , options] = put.mock.calls[0]!;
    expect(key).toMatch(/^\d{4}\/\d{2}\/[A-Za-z0-9_-]{22}\.png$/);
    expect(options).toMatchObject({
      sha256: CHECKSUM,
      httpMetadata: {
        contentType: "image/png",
        contentDisposition: "inline",
        cacheControl: "public, max-age=31536000, immutable, no-transform",
      },
      customMetadata: { mediaKind: "image" },
    });
  });

  it("accepts a supported video through the single upload path", async () => {
    const { env, ctx, put } = createEnvironment();
    const response = await handleRequest(
      uploadRequest({ "Content-Type": "video/quicktime" }),
      env,
      ctx,
    );

    expect(response.status).toBe(201);
    expect((await response.json()) as Record<string, unknown>).toMatchObject({ duplicate: false });
    expect(put.mock.calls[0]![0]).toMatch(/\.mov$/);
    expect(put.mock.calls[0]![2]).toMatchObject({ customMetadata: { mediaKind: "video" } });
  });

  it("recovers a single upload when R2 stored the object before returning an error", async () => {
    const { env, ctx, put, head, commit } = createEnvironment();
    put.mockRejectedValueOnce(new Error("Ambiguous R2 response"));
    head.mockResolvedValueOnce({
      key: "2026/07/recovered.png",
      size: PNG.byteLength,
      etag: "recovered-etag",
      customMetadata: { sha256: CHECKSUM, mediaKind: "image" },
    });

    const response = await handleRequest(uploadRequest(), env, ctx);

    expect(response.status).toBe(201);
    expect(head).toHaveBeenCalledOnce();
    expect(commit).toHaveBeenCalledOnce();
  });

  it("returns an existing object without writing duplicate bytes", async () => {
    const record = mediaRecord();
    const { env, ctx, pending, put, send } = createEnvironment({ state: "committed", record });
    const response = await handleRequest(uploadRequest(), env, ctx);
    await Promise.all(pending);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      checksum: CHECKSUM,
      duplicate: true,
      key: record.key,
    });
    expect(put).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ event_type: "image.duplicate", duplicate: true }),
      { contentType: "json" },
    );
  });
});

describe("multipart video upload API", () => {
  it("creates a checksum-bound R2 multipart session", async () => {
    const { env, ctx, createMultipartUpload, attachMultipart } = createEnvironment();
    const response = await handleRequest(
      jsonRequest("/v1/media/multipart/create", {
        checksum: CHECKSUM,
        contentType: "video/mp4",
        size: LARGE_SIZE,
      }),
      env,
      ctx,
    );

    expect(response.status).toBe(201);
    await expect(response.json()).resolves.toMatchObject({
      checksum: CHECKSUM,
      uploadId: "upload-id",
      reservationId: "reservation",
      partSize: 10 * 1024 * 1024,
    });
    expect(createMultipartUpload).toHaveBeenCalledOnce();
    expect(attachMultipart).toHaveBeenCalledWith("reservation", "upload-id");
  });

  it("uploads a validated multipart chunk", async () => {
    const { env, ctx, uploadPart } = createEnvironment();
    const part = new Uint8Array(5 * 1024 * 1024);
    const partChecksum = createHash("sha256").update(part).digest("hex");
    const response = await handleRequest(
      new Request(
        `https://image-upload.yshubham.com/v1/media/multipart/part?checksum=${CHECKSUM}&reservationId=reservation&uploadId=upload-id&partNumber=1`,
        {
          method: "PUT",
          headers: {
            Authorization: `Bearer ${TOKEN}`,
            "Content-Length": String(part.byteLength),
            "X-Part-SHA256": partChecksum,
          },
          body: part,
          duplex: "half",
        } as RequestInit,
      ),
      env,
      ctx,
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ partNumber: 1, etag: "part-1" });
    expect(uploadPart).toHaveBeenCalledOnce();
  });

  it("rejects a multipart chunk whose checksum does not match", async () => {
    const { env, ctx, uploadPart } = createEnvironment();
    const part = new Uint8Array(5 * 1024 * 1024);
    const response = await handleRequest(
      new Request(
        `https://image-upload.yshubham.com/v1/media/multipart/part?checksum=${CHECKSUM}&reservationId=reservation&uploadId=upload-id&partNumber=1`,
        {
          method: "PUT",
          headers: {
            Authorization: `Bearer ${TOKEN}`,
            "Content-Length": String(part.byteLength),
            "X-Part-SHA256": "f".repeat(64),
          },
          body: part,
          duplex: "half",
        } as RequestInit,
      ),
      env,
      ctx,
    );

    expect(response.status).toBe(400);
    expect(uploadPart).not.toHaveBeenCalled();
  });

  it("completes, verifies, workflows, and commits a multipart video", async () => {
    const { env, ctx, complete, create, commit } = createEnvironment();
    const parts = Array.from({ length: 10 }, (_, index) => ({
      partNumber: index + 1,
      etag: `part-${index + 1}`,
    }));
    const response = await handleRequest(
      jsonRequest("/v1/media/multipart/complete", {
        checksum: CHECKSUM,
        reservationId: "reservation",
        uploadId: "upload-id",
        parts,
      }),
      env,
      ctx,
    );

    expect(response.status).toBe(201);
    await expect(response.json()).resolves.toMatchObject({
      checksum: CHECKSUM,
      size: LARGE_SIZE,
      duplicate: false,
    });
    expect(complete).toHaveBeenCalledWith(parts);
    expect(create).toHaveBeenCalledOnce();
    expect(commit).toHaveBeenCalledOnce();
  });

  it("recovers when R2 completed multipart storage before returning an error", async () => {
    const { env, ctx, complete, head, commit } = createEnvironment();
    complete.mockRejectedValueOnce(new Error("Ambiguous multipart completion"));
    head.mockResolvedValueOnce({
      key: "2026/07/video.mp4",
      size: LARGE_SIZE,
      etag: "recovered-multipart-etag",
      customMetadata: { sha256: CHECKSUM, mediaKind: "video" },
    });
    const parts = Array.from({ length: 10 }, (_, index) => ({
      partNumber: index + 1,
      etag: `part-${index + 1}`,
    }));

    const response = await handleRequest(
      jsonRequest("/v1/media/multipart/complete", {
        checksum: CHECKSUM,
        reservationId: "reservation",
        uploadId: "upload-id",
        parts,
      }),
      env,
      ctx,
    );

    expect(response.status).toBe(201);
    expect(head).toHaveBeenCalledOnce();
    expect(commit).toHaveBeenCalledOnce();
  });

  it("treats an already-aborted R2 multipart session as successful cleanup", async () => {
    const { env, ctx, abort, release } = createEnvironment();
    abort.mockRejectedValueOnce(Object.assign(new Error("No such upload"), { code: "NoSuchUpload" }));

    const response = await handleRequest(
      jsonRequest("/v1/media/multipart/abort", {
        checksum: CHECKSUM,
        reservationId: "reservation",
        uploadId: "upload-id",
      }),
      env,
      ctx,
    );

    expect(response.status).toBe(204);
    expect(release).toHaveBeenCalledWith("reservation");
  });
});

describe("media event consumer", () => {
  it("sends a new event to Pipelines and Analytics Engine before acknowledging it", async () => {
    const event: MediaEvent = {
      event_id: "event-1",
      event_type: "video.uploaded",
      image_key: "2026/07/video.mp4",
      public_url: "https://images.yshubham.com/2026/07/video.mp4",
      content_type: "video/mp4",
      checksum: CHECKSUM,
      size: LARGE_SIZE,
      uploaded_at: "2026-07-31T00:00:00.000Z",
      workflow_id: `media-${CHECKSUM}`,
      duplicate: false,
      attempt: 1,
    };
    const first = vi.fn(async () => null);
    const run = vi.fn(async () => ({ success: true }));
    const prepare = vi.fn((sql: string) => ({
      bind: vi.fn(() => (sql.startsWith("SELECT") ? { first } : { run })),
    }));
    const streamSend = vi.fn(async () => undefined);
    const writeDataPoint = vi.fn();
    const ack = vi.fn();
    const retry = vi.fn();
    const batch = {
      messages: [{ id: "message-1", timestamp: new Date(), body: event, attempts: 1, ack, retry }],
      queue: "image-uploader-events",
    };
    const env = {
      IMAGE_CATALOG: { prepare },
      IMAGE_EVENTS_STREAM: { send: streamSend },
      IMAGE_ANALYTICS: { writeDataPoint },
    };

    await consumeMediaEvents(
      batch as unknown as MessageBatch<MediaEvent>,
      env as unknown as Pick<Env, "IMAGE_ANALYTICS" | "IMAGE_CATALOG" | "IMAGE_EVENTS_STREAM">,
    );

    expect(streamSend).toHaveBeenCalledWith([event]);
    expect(writeDataPoint).toHaveBeenCalledOnce();
    expect(run).toHaveBeenCalledOnce();
    expect(ack).toHaveBeenCalledOnce();
    expect(retry).not.toHaveBeenCalled();
  });
});
