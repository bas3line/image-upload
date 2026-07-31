import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { consumeImageEvents } from "../src/event-consumer";
import { handleRequest } from "../src/handler";
import type { ImageEvent, ImageRecord } from "../src/types";

const TOKEN = "a".repeat(64);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const CHECKSUM = createHash("sha256").update(PNG).digest("hex");

function createEnvironment(reservation?: { state: "committed"; record: ImageRecord }) {
  const put = vi.fn(async (key: string, value: ReadableStream | null, _options: unknown) => {
    const bytes = value ? new Uint8Array(await new Response(value).arrayBuffer()) : new Uint8Array();
    return { key, size: bytes.byteLength, etag: "test-etag" };
  });
  const reserve = vi.fn(async () => reservation ?? { state: "reserved", reservationId: "reservation" });
  const commit = vi.fn(async () => true);
  const release = vi.fn(async () => undefined);
  const send = vi.fn(async () => undefined);
  const create = vi.fn(async () => ({ id: `image-${CHECKSUM}` }));

  const env = {
    IMAGES_BUCKET: { put, delete: vi.fn(async () => undefined) },
    IMAGE_DEDUP: { getByName: vi.fn(() => ({ reserve, commit, release })) },
    IMAGE_EVENTS_QUEUE: { send },
    IMAGE_WORKFLOW: { create },
    PUBLIC_BASE_URL: "https://images.yshubham.com",
    UPLOAD_TOKEN: { get: vi.fn(async () => TOKEN) },
  };
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil: (promise: Promise<unknown>) => pending.push(promise) };

  return { env: env as unknown as Env, ctx: ctx as ExecutionContext, pending, put, reserve, commit, release, send, create };
}

function uploadRequest(overrides: HeadersInit = {}, body: BodyInit | null = PNG): Request {
  const headers = new Headers({
    Authorization: `Bearer ${TOKEN}`,
    "Content-Length": String(PNG.byteLength),
    "Content-Type": "image/png",
    "X-Content-SHA256": CHECKSUM,
  });
  new Headers(overrides).forEach((value, key) => headers.set(key, value));

  return new Request("https://image-upload.yshubham.com/v1/images", {
    method: "POST",
    headers,
    body,
    duplex: "half",
  } as RequestInit);
}

describe("image upload API", () => {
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

  it("rejects unsupported image types", async () => {
    const { env, ctx, put } = createEnvironment();
    const response = await handleRequest(
      uploadRequest({ "Content-Type": "image/svg+xml" }),
      env,
      ctx,
    );

    expect(response.status).toBe(415);
    expect(put).not.toHaveBeenCalled();
  });

  it("rejects uploads over 50 MiB before reading the body", async () => {
    const { env, ctx, put } = createEnvironment();
    const response = await handleRequest(
      uploadRequest({ "Content-Length": String(50 * 1024 * 1024 + 1) }),
      env,
      ctx,
    );

    expect(response.status).toBe(413);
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
    });
  });

  it("returns the existing object without writing duplicate bytes", async () => {
    const record: ImageRecord = {
      checksum: CHECKSUM,
      contentType: "image/png",
      etag: "existing-etag",
      key: "2026/07/existing.png",
      size: PNG.byteLength,
      uploadedAt: "2026-07-31T00:00:00.000Z",
      url: "https://images.yshubham.com/2026/07/existing.png",
      workflowId: `image-${CHECKSUM}`,
    };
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

describe("image event consumer", () => {
  it("sends a new event to Pipelines and Analytics Engine before acknowledging it", async () => {
    const event: ImageEvent = {
      event_id: "event-1",
      event_type: "image.uploaded",
      image_key: "2026/07/image.png",
      public_url: "https://images.yshubham.com/2026/07/image.png",
      content_type: "image/png",
      checksum: CHECKSUM,
      size: PNG.byteLength,
      uploaded_at: "2026-07-31T00:00:00.000Z",
      workflow_id: `image-${CHECKSUM}`,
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

    await consumeImageEvents(
      batch as unknown as MessageBatch<ImageEvent>,
      env as unknown as Pick<Env, "IMAGE_ANALYTICS" | "IMAGE_CATALOG" | "IMAGE_EVENTS_STREAM">,
    );

    expect(streamSend).toHaveBeenCalledWith([event]);
    expect(writeDataPoint).toHaveBeenCalledOnce();
    expect(run).toHaveBeenCalledOnce();
    expect(ack).toHaveBeenCalledOnce();
    expect(retry).not.toHaveBeenCalled();
  });
});
