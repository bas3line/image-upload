import { handleRequest } from "./handler";
import { consumeImageEvents } from "./event-consumer";
import type { ImageEvent } from "./types";

export { ImageDeduplicator } from "./deduplicator";
export { ImageCatalogWorkflow } from "./workflow";

export default {
  fetch(request, env, ctx): Promise<Response> {
    return handleRequest(request, env, ctx);
  },

  async queue(batch, env): Promise<void> {
    await consumeImageEvents(batch, env);
  },
} satisfies ExportedHandler<Env, ImageEvent>;
