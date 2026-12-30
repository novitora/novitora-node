import { createServer } from "node:http";
import { nodeWebhookHandler } from "@novitora/sdk/webhooks";
import { handlers } from "./work.js";

createServer(nodeWebhookHandler(handlers)).listen(process.env.PORT, "127.0.0.1");
