import { handleRequest } from "./handler";
import { consumeMediaEvents } from "./event-consumer";
import type { MediaEvent } from "./types";

export { ImageDeduplicator } from "./deduplicator";
export { ImageCatalogWorkflow } from "./workflow";

export default {
  fetch(request, env, ctx): Promise<Response> {
    return handleRequest(request, env, ctx);
  },

  async queue(batch, env): Promise<void> {
    await consumeMediaEvents(batch, env);
  },
} satisfies ExportedHandler<Env, MediaEvent>;
