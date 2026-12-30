// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { NovitoraError, WebhookVerificationError } from "./errors.js";
import type { components } from "./generated/openapi.js";
import { checkNames } from "./options.js";

type Schemas = components["schemas"];

/**
 * What a webhook brings. For every type that starts with `job.`, `data` is the job, and for one that starts with
 * `batch.` it is the batch: `WebhookEvent<Batch>`. Skip a type you do not know.
 */
export type WebhookEvent<Data = Schemas["Job"]> = Schemas["WebhookEvent"] & { data: Data };

export interface VerifyWebhookOptions {
  /** The webhook's secret (`whsec_…`), or several while you change it. */
  secret?: string | readonly string[] | undefined;
  /** Instead of a secret: the list in `(await webhooks.publicKeys()).public_keys`. One that fits is enough. */
  publicKeys?: string | readonly string[] | undefined;
  /** Goes with `publicKeys`: the webhook's id, or `webhook_endpoint_id` of `account.get()` for a job's own `webhook_url`. */
  endpointId?: string | undefined;
  /**
   * Seconds the call may be old, or early, 0 or more. 300 when left out, and that fits every call: each try is signed
   * with the time it goes out, also one that comes hours later or by hand. With more, somebody who has seen an old call
   * can send it to you again.
   */
  tolerance?: number | undefined;
  /** The time in Unix seconds, for tests. */
  now?: number | undefined;
}

const OPTIONS = {
  secret: true,
  publicKeys: true,
  endpointId: true,
  tolerance: true,
  now: true,
} satisfies Record<keyof VerifyWebhookOptions, true>;

/** The headers of a call: a `Headers` object, or a plain one as Node.js and most frameworks give it. */
export type WebhookHeaders =
  { get(name: string): string | null | undefined } | Record<string, string | readonly string[] | undefined>;

const MOST_SIGNATURES = 20;
/** Made when it is needed: the made-up browser of Jest has none, and the library has to load there. */
const encode = (text: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(text);

const headerIn = (headers: WebhookHeaders, name: string): string => {
  let value: unknown;
  if (typeof headers.get === "function") value = (headers.get as (name: string) => unknown)(name);
  else {
    for (const [key, one] of Object.entries(headers)) if (key.toLowerCase() === name) value = one;
  }
  if (typeof value !== "string" || !value) throw new WebhookVerificationError(`The call has no ${name} header.`);
  return value;
};

const bytesOf = (body: unknown): Uint8Array => {
  if (typeof body === "string") return encode(body);
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  if (ArrayBuffer.isView(body)) return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  throw new WebhookVerificationError(
    "Give verifyWebhook() the body as it arrived, as text or bytes, before anything parses it as JSON.",
  );
};

const decode = (text: string): Uint8Array<ArrayBuffer> | undefined => {
  try {
    return Uint8Array.from(atob(text), (character) => character.charCodeAt(0));
  } catch {
    return undefined;
  }
};

const signed = (parts: string[], body: Uint8Array): Uint8Array<ArrayBuffer> => {
  const head = encode(`${parts.join(".")}.`);
  const all = new Uint8Array(head.length + body.length);
  all.set(head);
  all.set(body, head.length);
  return all;
};

/**
 * Checks that a call to your webhook came from Novitora, and gives its event. Throws `WebhookVerificationError` when it
 * did not: answer 400 and do nothing else. The same event can come twice, so skip an `id` you have had.
 *
 * ```ts
 * const event = await verifyWebhook(await request.text(), request.headers, { secret });
 * if (event.type === "job.succeeded") console.log(event.data.download_url);
 * ```
 *
 * For an address that hears about batches, write `verifyWebhook<Batch>(…)`.
 */
export const verifyWebhook = async <Data = Schemas["Job"]>(
  body: string | Uint8Array | ArrayBuffer,
  headers: WebhookHeaders,
  options: VerifyWebhookOptions,
): Promise<WebhookEvent<Data>> => {
  checkNames(options, OPTIONS);
  const secrets = [options.secret ?? []].flat();
  const publicKeys = [options.publicKeys ?? []].flat();
  if (secrets.length === 0 && publicKeys.length === 0) {
    throw new NovitoraError("verifyWebhook() needs the webhook's `secret`, or `publicKeys` with `endpointId`.");
  }
  if (publicKeys.length > 0 && !options.endpointId) {
    throw new NovitoraError(
      "With `publicKeys`, verifyWebhook() needs `endpointId`: a call for another webhook would pass too.",
    );
  }
  // What is wrong in the setup is no false call: it has to be seen, not answered with 400.
  const { tolerance = 300, now = Date.now() / 1000 } = options;
  if (!Number.isFinite(tolerance) || tolerance < 0 || !Number.isFinite(now)) {
    throw new NovitoraError("`tolerance` is a number of seconds, 0 or more, and `now` a time in Unix seconds.");
  }
  const hmacKeys = secrets.map((secret) => {
    const key = typeof secret === "string" && secret.startsWith("whsec_") ? decode(secret.slice(6)) : undefined;
    if (!key?.length) throw new NovitoraError("A webhook secret starts with whsec_ and is copied whole.");
    return key;
  });
  const verifyKeys = publicKeys.map((text) => {
    const key = typeof text === "string" && text.startsWith("whpk_") ? decode(text.slice(5)) : undefined;
    if (key?.length !== 32) throw new NovitoraError("A public key starts with whpk_ and is copied whole.");
    return key;
  });

  const bytes = bytesOf(body);
  const id = headerIn(headers, "webhook-id");
  const time = headerIn(headers, "webhook-timestamp");
  const signatures = headerIn(headers, "webhook-signature").split(" ").filter(Boolean).slice(0, MOST_SIGNATURES);
  if (!/^\d{1,12}$/.test(time)) throw new WebhookVerificationError("The webhook-timestamp header is no time.");
  if (Math.abs(now - Number(time)) > tolerance) {
    throw new WebhookVerificationError("The call is too old, or this server's clock is wrong.");
  }

  const { subtle } = crypto;
  let good = false;
  if (hmacKeys.length > 0) {
    const text = signed([id, time], bytes);
    for (const raw of hmacKeys) {
      const key = await subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
      for (const signature of signatures) {
        const value = signature.startsWith("v1,") ? decode(signature.slice(3)) : undefined;
        if (value && (await subtle.verify("HMAC", key, value, text))) good = true;
      }
    }
  }
  if (verifyKeys.length > 0) {
    const digest = await subtle.digest("SHA-256", signed([options.endpointId as string, id, time], bytes));
    for (const raw of verifyKeys) {
      const key = await subtle.importKey("raw", raw, { name: "Ed25519" }, false, ["verify"]);
      for (const signature of signatures) {
        const value = signature.startsWith("v2a,") ? decode(signature.slice(4)) : undefined;
        if (value && (await subtle.verify({ name: "Ed25519" }, key, value, digest))) good = true;
      }
    }
  }
  if (!good) throw new WebhookVerificationError("No signature of this call fits.");

  try {
    const event: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    // The id that counts is the one in the header.
    if (typeof event === "object" && event !== null && !Array.isArray(event))
      return { ...event, id } as WebhookEvent<Data>;
  } catch {
    // Said below.
  }
  throw new WebhookVerificationError("The body of the call is no event.");
};
