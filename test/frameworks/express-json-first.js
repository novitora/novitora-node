// The most common mistake.
import { nodeWebhookHandler } from "@novitora/sdk/webhooks";
import express from "express";
import { handlers } from "./work.js";

const app = express();
app.use(express.json());
app.post("/novitora", nodeWebhookHandler(handlers));
app.listen(process.env.PORT, "127.0.0.1");
