import type { MediaEvent } from "./types";

export async function consumeMediaEvents(
  batch: MessageBatch<MediaEvent>,
  env: Pick<Env, "IMAGE_ANALYTICS" | "IMAGE_CATALOG" | "IMAGE_EVENTS_STREAM">,
): Promise<void> {
  for (const message of batch.messages) {
    const event = { ...message.body, attempt: message.attempts };
    try {
      const delivered = await env.IMAGE_CATALOG.prepare(
        "SELECT event_id FROM event_deliveries WHERE event_id = ?",
      )
        .bind(event.event_id)
        .first<{ event_id: string }>();
      if (delivered) {
        message.ack();
        continue;
      }

      await env.IMAGE_EVENTS_STREAM.send([event]);
      env.IMAGE_ANALYTICS.writeDataPoint({
        indexes: [event.checksum],
        blobs: [event.event_type, event.content_type, event.image_key, String(event.duplicate)],
        doubles: [event.size, event.attempt],
      });
      await env.IMAGE_CATALOG.prepare(
        `INSERT INTO event_deliveries (event_id, image_checksum, event_type, delivered_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(event_id) DO NOTHING`,
      )
        .bind(event.event_id, event.checksum, event.event_type, new Date().toISOString())
        .run();
      message.ack();
    } catch (error) {
      console.error({
        event: "image.event_delivery_failed",
        eventId: event.event_id,
        attempt: message.attempts,
        message: error instanceof Error ? error.message : "Unknown delivery error",
      });
      message.retry();
    }
  }
}
