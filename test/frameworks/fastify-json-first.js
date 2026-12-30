import { nodeWebhookHandler } from "@novitora/sdk/webhooks";
import Fastify from "fastify";
import { handlers } from "./work.js";

const app = Fastify();
app.post("/novitora", nodeWebhookHandler(handlers));
await app.listen({ port: Number(process.env.PORT), host: "127.0.0.1" });
