import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import type { CatalogWorkflowParams, ImageEvent } from "./types";

export class ImageCatalogWorkflow extends WorkflowEntrypoint<Env, CatalogWorkflowParams> {
  override async run(event: WorkflowEvent<CatalogWorkflowParams>, step: WorkflowStep): Promise<void> {
    const image = event.payload;

    await step.do(
      "verify stored image",
      { retries: { limit: 5, delay: "5 seconds", backoff: "exponential" } },
      async () => {
        const object = await this.env.IMAGES_BUCKET.head(image.key);
        if (
          !object ||
          object.size !== image.size ||
          object.customMetadata?.sha256 !== image.checksum
        ) {
          throw new Error("Stored image metadata did not pass verification");
        }
      },
    );

    await step.do(
      "catalog image",
      { retries: { limit: 5, delay: "5 seconds", backoff: "exponential" } },
      async () => {
        await this.env.IMAGE_CATALOG.prepare(
          `INSERT INTO images (
             checksum, object_key, public_url, content_type, size, etag,
             uploaded_at, workflow_id, verified_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(checksum) DO NOTHING`,
        )
          .bind(
            image.checksum,
            image.key,
            image.url,
            image.contentType,
            image.size,
            image.etag,
            image.uploadedAt,
            image.workflowId,
            new Date().toISOString(),
          )
          .run();
      },
    );

    await step.do(
      "publish upload event",
      { retries: { limit: 5, delay: "5 seconds", backoff: "exponential" } },
      async (context) => {
        const message: ImageEvent = {
          event_id: crypto.randomUUID(),
          event_type: "image.uploaded",
          image_key: image.key,
          public_url: image.url,
          content_type: image.contentType,
          checksum: image.checksum,
          size: image.size,
          uploaded_at: image.uploadedAt,
          workflow_id: image.workflowId,
          duplicate: false,
          attempt: context.attempt,
        };
        await this.env.IMAGE_EVENTS_QUEUE.send(message, { contentType: "json" });
      },
    );
  }
}
