import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import type { CatalogWorkflowParams, MediaEvent } from "./types";

export class ImageCatalogWorkflow extends WorkflowEntrypoint<Env, CatalogWorkflowParams> {
  override async run(event: WorkflowEvent<CatalogWorkflowParams>, step: WorkflowStep): Promise<void> {
    const media = {
      ...event.payload,
      mediaKind:
        event.payload.mediaKind ?? (event.payload.contentType.startsWith("video/") ? "video" : "image"),
    };

    await step.do(
      "verify stored media",
      { retries: { limit: 5, delay: "5 seconds", backoff: "exponential" } },
      async () => {
        const object = await this.env.IMAGES_BUCKET.head(media.key);
        if (
          !object ||
          object.size !== media.size ||
          object.customMetadata?.sha256 !== media.checksum
        ) {
          throw new Error("Stored media metadata did not pass verification");
        }
      },
    );

    await step.do(
      "catalog media",
      { retries: { limit: 5, delay: "5 seconds", backoff: "exponential" } },
      async () => {
        await this.env.IMAGE_CATALOG.prepare(
          `INSERT INTO media (
             checksum, object_key, public_url, content_type, media_kind, size, etag,
             uploaded_at, workflow_id, verified_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(checksum) DO NOTHING`,
        )
          .bind(
            media.checksum,
            media.key,
            media.url,
            media.contentType,
            media.mediaKind,
            media.size,
            media.etag,
            media.uploadedAt,
            media.workflowId,
            new Date().toISOString(),
          )
          .run();
      },
    );

    await step.do(
      "publish upload event",
      { retries: { limit: 5, delay: "5 seconds", backoff: "exponential" } },
      async (context) => {
        const message: MediaEvent = {
          event_id: crypto.randomUUID(),
          event_type: `${media.mediaKind}.uploaded`,
          image_key: media.key,
          public_url: media.url,
          content_type: media.contentType,
          checksum: media.checksum,
          size: media.size,
          uploaded_at: media.uploadedAt,
          workflow_id: media.workflowId,
          duplicate: false,
          attempt: context.attempt,
        };
        await this.env.IMAGE_EVENTS_QUEUE.send(message, { contentType: "json" });
      },
    );
  }
}
