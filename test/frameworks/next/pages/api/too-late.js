import { nodeWebhookHandler } from "@novitora/sdk/webhooks";
import { handlers } from "../../../work.js";

export default nodeWebhookHandler(handlers);
