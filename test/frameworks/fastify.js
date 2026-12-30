import { nodeWebhookHandler } from "@novitora/sdk/webhooks";
import Fastify from "fastify";
import { handlers } from "./work.js";

const app = Fastify();
app.register(async (hooks) => {
  // For the routes in here alone: the body stays as it arrived.
  hooks.addContentTypeParser("application/json", { parseAs: "buffer" }, (_request, body, done) => done(null, body));
  hooks.post("/novitora", nodeWebhookHandler(handlers));
});
app.post("/other", async (request) => ({ a: Number(request.body.a) }));
await app.listen({ port: Number(process.env.PORT), host: "127.0.0.1" });
