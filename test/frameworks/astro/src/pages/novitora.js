import { webhookHandler } from "@novitora/sdk/webhooks";
import { handlers } from "../../../work.js";

export const prerender = false;
export const POST = webhookHandler(handlers);
