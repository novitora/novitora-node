import { createServer } from "node:http";
import { Readable } from "node:stream";
import { webhookHandler } from "@novitora/sdk/webhooks";
import { Hono } from "hono";
import { handlers } from "./work.js";

const app = new Hono();
app.post("/novitora", webhookHandler(handlers));
app.use(async (c, next) => {
  await c.req.json();
  await next();
});
app.post("/too-late", webhookHandler(handlers));

// Hono speaks the web's own Request, so Node.js needs these few lines in front.
createServer(async (request, response) => {
  const init = { method: request.method, headers: request.headers };
  if (request.method === "POST") Object.assign(init, { body: Readable.toWeb(request), duplex: "half" });
  const answer = await app.fetch(new Request(`http://localhost${request.url}`, init));
  response.writeHead(answer.status, Object.fromEntries(answer.headers));
  response.end(await answer.text());
}).listen(process.env.PORT, "127.0.0.1");
