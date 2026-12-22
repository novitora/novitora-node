// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
export type {
  ConvertParams,
  ConvertSource,
  ConvertWithKeyParams,
  ConvertWithSignedUrlParams,
  OperationFile,
  PendingJob,
  RunOperationParams,
  WaitOptions,
} from "./client.js";
export { Conversion, Credits, DEFAULT_WAIT_TIMEOUT_MS, Formats, Jobs, Novitora, Operations } from "./client.js";
export type { ClientOptions, RequestOptions } from "./core.js";
export * from "./errors.js";
export { API_SPEC_VERSION } from "./generated/spec-version.js";
export type {
  ConversionOptions,
  ConversionPair,
  CreditsResponse,
  DeleteFilesResponse,
  FormatsResponse,
  JobStatus,
  MetadataReport,
  Notice,
  OperationInfo,
  OperationName,
  OperationOptions,
  OperationsResponse,
  SignedUrl,
  WebhookDelivery,
  WebhookEndpoint,
  WebhookEndpointParams,
  WebhookEndpointWithSecret,
  WebhookEvent,
  WebhookEventType,
  WebhookResendResponse,
} from "./types.js";
export type { Uploadable } from "./uploads.js";
export { VERSION } from "./version.js";
export type { VerifyWebhookOptions } from "./webhooks.js";
export { verifyWebhook, WEBHOOK_SIGNATURE_HEADER, WEBHOOK_TOLERANCE_SECONDS, Webhooks } from "./webhooks.js";

import { Novitora } from "./client.js";
export default Novitora;
