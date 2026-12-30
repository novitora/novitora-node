import { env } from "cloudflare:workers";
import { webhookHandler } from "@novitora/sdk/webhooks";
import { handlers } from "./work.js";

export default { fetch: webhookHandler(handlers, { secret: env.NOVITORA_WEBHOOK_SECRET }) };
