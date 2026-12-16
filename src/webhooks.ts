// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import type { APIClient, RequestOptions } from "./core.js";
import { NovitoraError, WebhookVerificationError } from "./errors.js";
import type {
  WebhookDelivery,
  WebhookEndpoint,
  WebhookEndpointParams,
  WebhookEndpointWithSecret,
  WebhookEvent,
  WebhookResendResponse,
} from "./types.js";

/** How old a signature's timestamp may be, in seconds, before `verifyWebhook()` refuses it: the API's 5 minutes. */
export const WEBHOOK_TOLERANCE_SECONDS = 300;

/** The header that carries a webhook's signature: `t=<unix seconds>,v1=<hex HMAC-SHA256>`. */
export const WEBHOOK_SIGNATURE_HEADER = "x-novitora-signature";

export interface VerifyWebhookOptions {
  /** Seconds a signature's timestamp may differ from now. 300 by default; the API retries with a fresh one. */
  tolerance?: number;
  /** The current time in unix seconds, for tests. */
  now?: number;
}

const encoder = new TextEncoder();

const bytesOf = (rawBody: string | Uint8Array | ArrayBuffer): Uint8Array => {
  if (typeof rawBody === "string") return encoder.encode(rawBody);
  if (rawBody instanceof ArrayBuffer) return new Uint8Array(rawBody);
  if (ArrayBuffer.isView(rawBody)) return new Uint8Array(rawBody.buffer, rawBody.byteOffset, rawBody.byteLength);
  // A verification error, so a receiver answers 400: a body parser that skipped the request (another Content-Type,
  // an empty body) leaves `{}` or undefined here, and the sender chose that, not the receiver's code.
  throw new WebhookVerificationError(
    "Pass verifyWebhook() the raw request body as a string or bytes, before any JSON parsing: a parsed and " +
      "re-serialised body no longer matches its signature.",
  );
};

const hexOf = (bytes: ArrayBuffer): string =>
  Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");

/** Compares two strings in time that depends only on their length, so a guess learns nothing from timing. */
const constantTimeEqual = (a: string, b: string): boolean => {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return difference === 0;
};

/**
 * Checks that a webhook request came from Novitora and returns its event. Pass the raw body exactly as it
 * arrived, the `X-Novitora-Signature` header and the endpoint's secret (`whsec_...`, from `webhooks.create()`)
 * or the job's `webhookSecret`. Throws `WebhookVerificationError` when the request must be refused: answer it
 * with 400 and do not act on it. Deliveries can repeat, so drop an event whose `id` you have already handled.
 *
 * ```ts
 * const event = await verifyWebhook(rawBody, request.headers.get("x-novitora-signature"), secret);
 * if (event.type === "job.completed") console.log(event.data.downloadLink);
 * ```
 */
export async function verifyWebhook(
  rawBody: string | Uint8Array | ArrayBuffer,
  header: string | null | undefined,
  secret: string,
  options: VerifyWebhookOptions = {},
): Promise<WebhookEvent> {
  if (typeof secret !== "string" || secret === "") {
    throw new NovitoraError("Pass verifyWebhook() the endpoint's or the job's webhook secret.");
  }
  const body = bytesOf(rawBody);
  if (typeof header !== "string" || header.trim() === "") {
    throw new WebhookVerificationError("The request has no X-Novitora-Signature header.");
  }

  let timestamp: number | undefined;
  const signatures: string[] = [];
  for (const part of header.split(",")) {
    const pair = part.trim();
    const equals = pair.indexOf("=");
    if (equals < 0) continue;
    const key = pair.slice(0, equals);
    const value = pair.slice(equals + 1);
    if (key === "t" && /^\d{1,12}$/.test(value)) timestamp = Number(value);
    if (key === "v1" && /^[0-9a-f]{64}$/i.test(value)) signatures.push(value.toLowerCase());
  }
  if (timestamp === undefined || signatures.length === 0) {
    throw new WebhookVerificationError("The X-Novitora-Signature header is not t=<seconds>,v1=<signature>.");
  }

  const tolerance = options.tolerance ?? WEBHOOK_TOLERANCE_SECONDS;
  const now = options.now ?? Math.floor(Date.now() / 1000);
  if (Math.abs(now - timestamp) > tolerance) {
    throw new WebhookVerificationError(
      `The signature's timestamp is ${Math.abs(now - timestamp)} s from now, more than the ${tolerance} s allowed.`,
    );
  }

  const prefix = encoder.encode(`${timestamp}.`);
  const signed = new Uint8Array(prefix.length + body.length);
  signed.set(prefix);
  signed.set(body, prefix.length);
  const key = await globalThis.crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const expected = hexOf(await globalThis.crypto.subtle.sign("HMAC", key, signed));
  // Every signature is compared, not only until the first match, so the time taken says nothing either.
  let matched = false;
  for (const signature of signatures) matched = constantTimeEqual(signature, expected) || matched;
  if (!matched) throw new WebhookVerificationError("No signature matches this body and secret.");

  let event: unknown;
  try {
    event = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(body));
  } catch {
    throw new WebhookVerificationError("The signed body is not JSON.");
  }
  if (typeof event !== "object" || event === null || Array.isArray(event)) {
    throw new WebhookVerificationError("The signed body is not a webhook event.");
  }
  return event as WebhookEvent;
}

/** Webhook endpoints: every job of this API key that ends is POSTed to each active endpoint. */
export class Webhooks {
  readonly #client: APIClient;
  constructor(client: APIClient) {
    this.#client = client;
  }

  /**
   * Adds an endpoint (https, public addresses only; at most 5 a key). The answer's `secret` signs its requests
   * and is shown only this once: store it where `verifyWebhook()` can read it.
   */
  async create(params: WebhookEndpointParams, options?: RequestOptions): Promise<WebhookEndpointWithSecret> {
    const { data } = await this.#client.request<WebhookEndpointWithSecret>(
      // Sending it twice would add two endpoints, so only refusals made before anything was stored retry.
      { method: "POST", path: "/v1/webhooks", body: { json: params }, auth: true, retry: "refusals-only" },
      options,
    );
    return data;
  }

  /** This key's endpoints, active and disabled. Secrets are never listed. */
  async list(options?: RequestOptions): Promise<WebhookEndpoint[]> {
    const { data } = await this.#client.request<{ data: WebhookEndpoint[] }>(
      { method: "GET", path: "/v1/webhooks", auth: true, retry: "idempotent" },
      options,
    );
    return data.data;
  }

  /** Deletes an endpoint (`we_...`). It gets no more events, retries still due included. */
  async delete(id: string, options?: RequestOptions): Promise<void> {
    await this.#client.request<undefined>(
      { method: "DELETE", path: `/v1/webhooks/${encodeURIComponent(id)}`, auth: true, retry: "idempotent" },
      options,
    );
  }

  /** The latest delivery attempts, newest first, kept 30 days: what each endpoint answered and what came of it. */
  async deliveries(params: { limit?: number } = {}, options?: RequestOptions): Promise<WebhookDelivery[]> {
    const { data } = await this.#client.request<{ data: WebhookDelivery[] }>(
      {
        method: "GET",
        path: "/v1/webhooks/deliveries",
        query: { limit: params.limit },
        auth: true,
        retry: "idempotent",
      },
      options,
    );
    return data.data;
  }

  /** Queues one immediate retry of a dead-letter delivery whose job's files are still available. */
  async resendDelivery(id: string, options?: RequestOptions): Promise<WebhookResendResponse> {
    const { data } = await this.#client.request<WebhookResendResponse>(
      {
        method: "POST",
        path: `/v1/webhooks/deliveries/${encodeURIComponent(id)}/resend`,
        auth: true,
        retry: "refusals-only",
      },
      options,
    );
    return data;
  }
}
