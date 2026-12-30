// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { createHash, createHmac, generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import { NovitoraError, verifyWebhook, WebhookVerificationError } from "../src/index.js";

const now = 1_798_000_000;
const id = "evt_1";
const body = JSON.stringify({
  id,
  type: "job.succeeded",
  timestamp: "2026-12-21T10:00:04Z",
  data: { id: "job_1", note: "ж" },
});
const secretOf = (text: string) => `whsec_${Buffer.from(text).toString("base64")}`;
const v1 = (secret: string, text = body, time = now) =>
  `v1,${createHmac("sha256", Buffer.from(secret.slice(6), "base64"))
    .update(`${id}.${time}.${text}`)
    .digest("base64")}`;
const pair = generateKeyPairSync("ed25519");
const publicKey = `whpk_${pair.publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("base64")}`;
const v2a = (endpoint: string) =>
  `v2a,${sign(null, createHash("sha256").update(`${endpoint}.${id}.${now}.${body}`).digest(), pair.privateKey).toString("base64")}`;
const headers = (signature: string, time: number | string = now) => ({
  "Webhook-Id": id,
  "webhook-timestamp": String(time),
  "webhook-signature": signature,
});
const secret = secretOf("a secret of one webhook");

describe("lets in", () => {
  it.each([
    ["a call with the secret", headers(v1(secret)), { secret }],
    ["headers as a Headers object", new Headers(headers(v1(secret))), { secret }],
    [
      "six signatures, the last one fits",
      headers(
        [...Array(5)]
          .map((_, i) => v1(secretOf(`old ${i}`)))
          .concat(v1(secret))
          .join(" "),
      ),
      { secret },
    ],
    ["the second of our two secrets", headers(`${v1(secret)} ${v2a("wh_1")}`), { secret: [secretOf("new"), secret] }],
    [
      "one public key of several, for this webhook",
      headers(`v1,AAAA ${v2a("wh_1")}`),
      { publicKeys: [`whpk_${Buffer.alloc(32, 9).toString("base64")}`, publicKey], endpointId: "wh_1" },
    ],
    ["a public key as text", headers(v2a("wh_1")), { publicKeys: publicKey, endpointId: "wh_1" }],
  ])("%s", async (_, given, options) => {
    const event = await verifyWebhook(body, given, { ...options, now });
    expect(event.data.id).toBe("job_1");
    expect(await verifyWebhook(Buffer.from(body), given, { ...options, now })).toEqual(event);
  });
});

it.each([undefined, null, "", "evt_2"])("gives the id of the header when the body says %j", async (other) => {
  const bare = JSON.stringify({ id: other, type: "job.succeeded", data: { id: "job_1" } });
  const event = await verifyWebhook(bare, headers(v1(secret, bare)), { secret, now });
  expect(event).toEqual({ id, type: "job.succeeded", data: { id: "job_1" } });
});

describe("refuses", () => {
  it.each([
    ["another secret", body, headers(v1(secretOf("wrong"))), { secret }],
    ["a changed body", body.replace("job_1", "job_2"), headers(v1(secret)), { secret }],
    ["a call that is six minutes old", body, headers(v1(secret, body, now - 360), now - 360), { secret }],
    ["a changed time", body, headers(v1(secret, body, now - 360)), { secret }],
    [
      "a call that was made for another webhook",
      body,
      headers(v2a("wh_2")),
      { publicKeys: [publicKey], endpointId: "wh_1" },
    ],
    ["no signature", body, headers(""), { secret }],
    ["a time that is none", body, headers(v1(secret), "1e9"), { secret }],
    ["a body that somebody parsed", {} as string, headers(v1(secret)), { secret }],
    ["signatures that are no base64", body, headers("v1,%%% v2a,%%% v1a,x"), { secret }],
  ])("%s", async (_, text, given, options) => {
    await expect(verifyWebhook(text, given, { ...options, now })).rejects.toBeInstanceOf(WebhookVerificationError);
  });
});

it.each([
  ["no secret", {}],
  ["an empty secret", { secret: "" }],
  ["a secret without its beginning", { secret: "abc" }],
  ["public keys without the webhook's id", { publicKeys: [publicKey] }],
  // Each of these would let in a call of any age.
  ["a tolerance that is no number", { secret, tolerance: Number.NaN }],
  ["a tolerance without an end", { secret, tolerance: Number.POSITIVE_INFINITY }],
  ["a tolerance as text", { secret, tolerance: "300" as never }],
  ["a time that is no number", { secret, now: Number.NaN }],
])("a mistake in the setup is no false call: %s", async (_, options) => {
  const year = 365 * 24 * 3600;
  const old = headers(v1(secret, body, now - year), now - year);
  const error = await verifyWebhook(body, old, { now, ...options }).catch((e) => e);
  expect(error).toBeInstanceOf(NovitoraError);
  expect(error).not.toBeInstanceOf(WebhookVerificationError);
});
