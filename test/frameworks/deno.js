import { webhookHandler } from "@novitora/sdk/webhooks";
import { handlers } from "./work.js";

Deno.serve({ port: Number(Deno.env.get("PORT")), hostname: "127.0.0.1" }, webhookHandler(handlers));
