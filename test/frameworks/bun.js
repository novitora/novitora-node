import { webhookHandler } from "@novitora/sdk/webhooks";
import { handlers } from "./work.js";

Bun.serve({
  port: Number(process.env.PORT),
  hostname: "127.0.0.1",
  routes: { "/novitora": { POST: webhookHandler(handlers) } },
});
