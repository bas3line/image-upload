import { DurableObject } from "cloudflare:workers";
import type { ImageRecord } from "./types";

const RESERVATION_TTL_MS = 5 * 60 * 1000;

interface Reservation {
  id: string;
  record: ImageRecord;
}

export type ReservationResult =
  | { state: "reserved"; reservationId: string }
  | { state: "pending" }
  | { state: "committed"; record: ImageRecord };

interface StoredState extends Record<string, SqlStorageValue> {
  reservation_id: string;
  status: "pending" | "committed";
  record_json: string;
  updated_at: number;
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
  }

  reserve(record: ImageRecord): ReservationResult {
    const current = this.ctx.storage.sql
      .exec<StoredState>(
        "SELECT reservation_id, status, record_json, updated_at FROM image_state WHERE singleton = 1",
      )
      .toArray()[0];

    if (current?.status === "committed") {
      return { state: "committed", record: JSON.parse(current.record_json) as ImageRecord };
    }

    const now = Date.now();
    if (current && now - current.updated_at < RESERVATION_TTL_MS) {
      return { state: "pending" };
    }

    const reservation: Reservation = { id: crypto.randomUUID(), record };
    this.ctx.storage.sql.exec(
      `INSERT INTO image_state (singleton, reservation_id, status, record_json, updated_at)
       VALUES (1, ?, 'pending', ?, ?)
       ON CONFLICT(singleton) DO UPDATE SET
         reservation_id = excluded.reservation_id,
         status = excluded.status,
         record_json = excluded.record_json,
         updated_at = excluded.updated_at`,
      reservation.id,
      JSON.stringify(reservation.record),
      now,
    );
    return { state: "reserved", reservationId: reservation.id };
  }

  commit(reservationId: string, record: ImageRecord): boolean {
    const result = this.ctx.storage.sql.exec(
      `UPDATE image_state
       SET status = 'committed', record_json = ?, updated_at = ?
       WHERE singleton = 1 AND status = 'pending' AND reservation_id = ?`,
      JSON.stringify(record),
      Date.now(),
      reservationId,
    );
    return result.rowsWritten === 1;
  }

  release(reservationId: string): void {
    this.ctx.storage.sql.exec(
      "DELETE FROM image_state WHERE singleton = 1 AND status = 'pending' AND reservation_id = ?",
      reservationId,
    );
  }
}
