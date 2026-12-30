import { nodeWebhookHandler } from "@novitora/sdk/webhooks";
import { handlers } from "../../../work.js";

export const config = { api: { bodyParser: false } };
export default nodeWebhookHandler(handlers);
