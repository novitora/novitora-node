import { nodeWebhookHandler } from "@novitora/sdk/webhooks";
import express from "express";
import { handlers } from "./work.js";

const app = express();
app.post("/novitora", nodeWebhookHandler(handlers));
app.use(express.json());
app.post("/other", (request, response) => response.json({ a: Number(request.body.a) }));
app.listen(process.env.PORT, "127.0.0.1");
