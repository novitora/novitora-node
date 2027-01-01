// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
export type { Batch, BatchInput } from "./batches.js";
export type { FileObject, Job, ToolInput, ToolName } from "./client.js";
export { Novitora } from "./client.js";
export type { DownloadSource } from "./download.js";
export { Download } from "./download.js";
export {
  AbortError,
  APIConnectionError,
  APIError,
  APITimeoutError,
  AuthenticationError,
  ConflictError,
  InvalidRequestError,
  JobFailedError,
  JobWarningError,
  NotFoundError,
  NovitoraError,
  PaymentRequiredError,
  PermissionDeniedError,
  RateLimitError,
  ServerError,
  WebhookVerificationError,
} from "./errors.js";
export type { CallEvent, JobEvent, NovitoraEvent, ProgressEvent, RetryEvent, RunEvent } from "./events.js";
export type { FileInput, LazyFile } from "./files.js";
export type { components, operations, paths } from "./generated/openapi.js";
export { API_SPEC_VERSION } from "./generated/spec-version.js";
export type { BatchInputs, ToolData, ToolInputs } from "./generated/tools.js";
export type { Page, Pages } from "./pages.js";
export type { ErrorReport } from "./report.js";
export { errorReport } from "./report.js";
export type { FetchLike } from "./runtime.js";
export type { ByteStream, StreamOptions } from "./streams.js";
export { fromStream } from "./streams.js";
export type { ClientOptions, RequestOptions } from "./transport.js";
export { VERSION } from "./version.js";
export type { RunOptions, WaitOptions } from "./wait.js";
export { hasEnded } from "./wait.js";
export type { VerifyWebhookOptions, WebhookEvent, WebhookHeaders } from "./webhooks.js";
export { verifyWebhook } from "./webhooks.js";

import { Novitora } from "./client.js";
export default Novitora;
