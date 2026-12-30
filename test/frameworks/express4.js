import { nodeWebhookHandler } from "@novitora/sdk/webhooks";
import express from "express4";
import { handlers } from "./work.js";

const app = express();
app.use(express.urlencoded({ extended: true })); // leaves `{}` as the body, without having read it
app.post("/novitora", nodeWebhookHandler(handlers));
app.post("/raw", express.raw({ type: "application/json" }), nodeWebhookHandler(handlers));
app.listen(process.env.PORT, "127.0.0.1");
