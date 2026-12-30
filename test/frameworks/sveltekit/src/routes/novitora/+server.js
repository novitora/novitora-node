import { webhookHandler } from "@novitora/sdk/webhooks";
import { handlers } from "../../../../work.js";

export const POST = webhookHandler(handlers);
