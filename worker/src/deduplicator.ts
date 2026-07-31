import { DurableObject } from "cloudflare:workers";
import type { MediaRecord } from "./types";

const RESERVATION_TTL_MS = 24 * 60 * 60 * 1000;
const RECOVERY_RETRY_MS = 60 * 60 * 1000;

export type ReservationResult =
  | { state: "reserved"; reservationId: string }
  | { state: "pending" }
  | { state: "committed"; record: MediaRecord };

interface StoredState extends Record<string, SqlStorageValue> {
  reservation_id: string;
  status: "pending" | "committed";
  record_json: string;
  updated_at: number;
}

interface StoredMultipart extends Record<string, SqlStorageValue> {
  reservation_id: string;
  upload_id: string;
}

export class ImageDeduplicator extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS image_state (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        reservation_id TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending', 'committed')),
        record_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      )
    `);
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS multipart_session (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        reservation_id TEXT NOT NULL,
        upload_id TEXT NOT NULL
      )
    `);
  }

  async reserve(record: MediaRecord): Promise<ReservationResult> {
    const current = this.readState();
    if (current?.status === "committed") {
      const committed = parseRecord(current.record_json);
      if (!current.record_json.includes('"mediaKind"')) {
        this.ctx.storage.sql.exec(
          "UPDATE image_state SET record_json = ?, updated_at = ? WHERE singleton = 1",
          JSON.stringify(committed),
          Date.now(),
        );
      }
      return { state: "committed", record: committed };
    }

    if (current) {
      await this.ensureRecoveryAlarm(current.updated_at);
      return { state: "pending" };
    }

    const reservationId = crypto.randomUUID();
    const now = Date.now();
    this.ctx.storage.sql.exec("DELETE FROM multipart_session WHERE singleton = 1");
    this.ctx.storage.sql.exec(
      `INSERT INTO image_state (singleton, reservation_id, status, record_json, updated_at)
       VALUES (1, ?, 'pending', ?, ?)`,
      reservationId,
      JSON.stringify(record),
      now,
    );
    await this.ctx.storage.setAlarm(now + RESERVATION_TTL_MS);
    return { state: "reserved", reservationId };
  }

  async attachMultipart(reservationId: string, uploadId: string): Promise<boolean> {
    const current = this.readState();
    if (current?.status !== "pending" || current.reservation_id !== reservationId) {
      return false;
    }
    this.ctx.storage.sql.exec(
      `INSERT INTO multipart_session (singleton, reservation_id, upload_id)
       VALUES (1, ?, ?)
       ON CONFLICT(singleton) DO UPDATE SET
         reservation_id = excluded.reservation_id,
         upload_id = excluded.upload_id`,
      reservationId,
      uploadId,
    );
    await this.touchReservation();
    return true;
  }

  async getMultipart(reservationId: string, uploadId: string): Promise<MediaRecord | null> {
    const current = this.ctx.storage.sql
      .exec<StoredState>(
        `SELECT s.reservation_id, s.status, s.record_json, s.updated_at
         FROM image_state s
         JOIN multipart_session m ON m.singleton = s.singleton
         WHERE s.singleton = 1 AND s.status = 'pending'
           AND s.reservation_id = ? AND m.reservation_id = ? AND m.upload_id = ?`,
        reservationId,
        reservationId,
        uploadId,
      )
      .toArray()[0];
    if (!current) {
      return null;
    }
    await this.touchReservation();
    return parseRecord(current.record_json);
  }

  async commit(reservationId: string, record: MediaRecord): Promise<boolean> {
    const result = this.ctx.storage.sql.exec(
      `UPDATE image_state
       SET status = 'committed', record_json = ?, updated_at = ?
       WHERE singleton = 1 AND status = 'pending' AND reservation_id = ?`,
      JSON.stringify(record),
      Date.now(),
      reservationId,
    );
    if (result.rowsWritten !== 1) {
      return false;
    }
    this.ctx.storage.sql.exec("DELETE FROM multipart_session WHERE singleton = 1");
    await this.ctx.storage.deleteAlarm();
    return true;
  }

  async release(reservationId: string): Promise<void> {
    this.ctx.storage.sql.exec(
      "DELETE FROM multipart_session WHERE singleton = 1 AND reservation_id = ?",
      reservationId,
    );
    const result = this.ctx.storage.sql.exec(
      "DELETE FROM image_state WHERE singleton = 1 AND status = 'pending' AND reservation_id = ?",
      reservationId,
    );
    if (result.rowsWritten === 1) {
      await this.ctx.storage.deleteAlarm();
    }
  }

  override async alarm(): Promise<void> {
    const current = this.readState();
    if (!current || current.status === "committed") {
      await this.ctx.storage.deleteAlarm();
      return;
    }

    const record = parseRecord(current.record_json);
    let object: R2Object | null;
    try {
      object = await this.env.IMAGES_BUCKET.head(record.key);
    } catch (error) {
      this.logRecoveryFailure("head", record, error);
      await this.ctx.storage.setAlarm(Date.now() + RECOVERY_RETRY_MS);
      return;
    }

    if (object) {
      if (!matchesRecord(object, record)) {
        try {
          await this.env.IMAGES_BUCKET.delete(record.key);
          await this.clearPending(current.reservation_id);
        } catch (error) {
          this.logRecoveryFailure("delete", record, error);
          await this.ctx.storage.setAlarm(Date.now() + RECOVERY_RETRY_MS);
        }
        return;
      }

      const committedRecord = { ...record, etag: object.etag, size: object.size };
      try {
        await this.ensureWorkflow(committedRecord);
      } catch (error) {
        this.logRecoveryFailure("workflow", record, error);
        await this.ctx.storage.setAlarm(Date.now() + RECOVERY_RETRY_MS);
        return;
      }

      await this.commit(current.reservation_id, committedRecord);
      console.log({ event: "media.reservation_recovered", key: record.key, checksum: record.checksum });
      return;
    }

    const multipart = this.readMultipart();
    if (multipart) {
      try {
        await this.env.IMAGES_BUCKET.resumeMultipartUpload(record.key, multipart.upload_id).abort();
      } catch (error) {
        if (isMissingMultipartUpload(error)) {
          await this.clearPending(current.reservation_id);
          return;
        }
        this.logRecoveryFailure("abort", record, error);
        await this.ctx.storage.setAlarm(Date.now() + RECOVERY_RETRY_MS);
        return;
      }
    }
    await this.clearPending(current.reservation_id);
  }

  private readState(): StoredState | undefined {
    return this.ctx.storage.sql
      .exec<StoredState>(
        "SELECT reservation_id, status, record_json, updated_at FROM image_state WHERE singleton = 1",
      )
      .toArray()[0];
  }

  private readMultipart(): StoredMultipart | undefined {
    return this.ctx.storage.sql
      .exec<StoredMultipart>(
        "SELECT reservation_id, upload_id FROM multipart_session WHERE singleton = 1",
      )
      .toArray()[0];
  }

  private async touchReservation(): Promise<void> {
    const now = Date.now();
    this.ctx.storage.sql.exec(
      "UPDATE image_state SET updated_at = ? WHERE singleton = 1 AND status = 'pending'",
      now,
    );
    await this.ctx.storage.setAlarm(now + RESERVATION_TTL_MS);
  }

  private async ensureRecoveryAlarm(updatedAt: number): Promise<void> {
    const existing = await this.ctx.storage.getAlarm();
    if (existing === null) {
      await this.ctx.storage.setAlarm(Math.max(Date.now() + 1_000, updatedAt + RESERVATION_TTL_MS));
    }
  }

  private async clearPending(reservationId: string): Promise<void> {
    this.ctx.storage.sql.exec(
      "DELETE FROM multipart_session WHERE singleton = 1 AND reservation_id = ?",
      reservationId,
    );
    const result = this.ctx.storage.sql.exec(
      "DELETE FROM image_state WHERE singleton = 1 AND status = 'pending' AND reservation_id = ?",
      reservationId,
    );
    if (result.rowsWritten === 1 || !this.readState()) {
      await this.ctx.storage.deleteAlarm();
    }
  }

  private async ensureWorkflow(record: MediaRecord): Promise<void> {
    try {
      await this.env.IMAGE_WORKFLOW.create({ id: record.workflowId, params: record });
    } catch (createError) {
      const instance = await this.env.IMAGE_WORKFLOW.get(record.workflowId);
      const status = await instance.status();
      if (status.status === "errored" || status.status === "terminated") {
        await instance.restart();
        return;
      }
      if (status.status === "unknown") {
        throw createError;
      }
    }
  }

  private logRecoveryFailure(operation: string, record: MediaRecord, error: unknown): void {
    console.error({
      event: "media.reservation_recovery_failed",
      operation,
      key: record.key,
      checksum: record.checksum,
      message: error instanceof Error ? error.message : "Unknown recovery error",
    });
  }
}

function parseRecord(value: string): MediaRecord {
  const record = JSON.parse(value) as MediaRecord;
  return {
    ...record,
    mediaKind: record.mediaKind ?? (record.contentType.startsWith("video/") ? "video" : "image"),
  };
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
