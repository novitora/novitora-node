// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { contentDigest, createHasher, matchesFile } from "./checksum.js";
import { APIError, NovitoraError } from "./errors.js";
import { AT_ONCE, type Limiter, lastPart, ONE_REQUEST, ROUNDS, sendFile, tooSlow } from "./files.js";
import type { components } from "./generated/openapi.js";
import { endsAs } from "./last-calls.js";
import { runtime } from "./runtime.js";
import type { StreamFile } from "./streams.js";
import { either, type RequestOptions, segment, type Transport } from "./transport.js";
import { workOf } from "./watch.js";

type FileObject = components["schemas"]["FileObject"];

/** A stream goes out in parts of this size, in bigger ones when that would make more than so many of them. Big parts
 * keep the number of calls low, which is limited in a Cloudflare Worker. Like `ONE_REQUEST` none of the four ever changes:
 * a repeat with the same key has to ask for the same parts. */
const PART = 8 * 1024 * 1024;
const PARTS = 40;
const BIG_PART = 4 * PART;
const MOST_PARTS = 1000;
/** Bytes of a stream that are held at the same time. A part is held until the API has it, because no stream can be read
 * twice. */
const HELD = 64 * 1024 * 1024;

/** Bytes in each part of a stream. */
const partSizeOf = (size: number): number =>
  Math.max(PART, Math.min(BIG_PART, Math.ceil(size / PARTS)), Math.ceil(size / MOST_PARTS));

/**
 * Sends a stream while it arrives, and gives the file back as the API sees it. A part stays in memory until the API has
 * it, so a connection that breaks costs one part. What nobody knows the size of is collected first.
 */
export const sendStream = async (
  client: Transport,
  file: StreamFile,
  key: string,
  limit: Limiter,
  options: RequestOptions,
  patient = false,
): Promise<FileObject> => {
  await file.check();
  const { size } = file;
  const name = lastPart(file.name);
  if (size === undefined || size <= ONE_REQUEST) {
    try {
      return await sendFile(client, { blob: await file.blob(options.signal), name }, key, limit, options, patient);
    } finally {
      file.close(); // now, and not when all others of this job are sent as well
    }
  }

  const work = () => sendParts(client, file, { name, size, part_size: partSizeOf(size) }, key, limit, options, patient);
  return client.calls.follow("upload", work, options.signal);
};

/** The SHA-256 of bytes that are in memory. A Worker and a page have one that is faster than ours, for whole pieces only. */
const sha256Of = async (bytes: Uint8Array): Promise<Uint8Array> => {
  if (!runtime.hasher && globalThis.crypto?.subtle)
    return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as BufferSource));
  const hasher = createHasher();
  hasher.update(bytes);
  return hasher.digest();
};

/** No stream can be read twice, so the caller has to bring it once more. */
const checkSent = (uploaded: FileObject, digests: Uint8Array[], size: number): FileObject => {
  if (matchesFile(uploaded, undefined, digests, size)) return uploaded;
  throw endsAs(
    "damaged",
    new NovitoraError(
      "The uploaded file did not match its checksum. Make a new stream and try again with a new idempotencyKey.",
    ),
  );
};

const sendParts = async (
  client: Transport,
  file: StreamFile,
  json: { name: string; size: number; part_size: number },
  key: string,
  limit: Limiter,
  options: RequestOptions,
  patient: boolean,
): Promise<FileObject> => {
  const stop = new AbortController();
  const signal = either(options.signal, stop.signal);
  const ask = () =>
    client.json<FileObject>(
      { method: "POST", path: "/v1/files/start-upload", json, takesKey: true, patient, isStep: true },
      { ...options, signal, idempotencyKey: key },
    );
  let uploaded = await ask();
  let round = 1;
  let asking: Promise<void> | undefined;
  /** New addresses, once for all parts that found the old ones over. */
  const renew = async (old: number): Promise<void> => {
    if (old !== round) return;
    asking ??= ask()
      .then((answer) => {
        uploaded = answer;
        round++;
      })
      .finally(() => {
        asking = undefined;
      });
    await asking;
  };
  const missing = (number: number) => {
    const part = uploaded.upload?.parts.find((one) => one.number === number);
    return part?.received ? undefined : part;
  };

  /** True when it went now, false when an earlier try has sent it. */
  const put = async (number: number, body: Uint8Array, digest: string): Promise<boolean> => {
    for (let tried = 1; ; tried++) {
      const old = round;
      const part = missing(number);
      if (!part) return false;
      const headers = { ...uploaded.upload?.headers, "content-digest": digest };
      const call = {
        method: "PUT",
        path: client.link(part.url),
        body: client.takesBytes ? body : new Blob([body as Uint8Array<ArrayBuffer>]),
        headers,
        auth: false,
        patient,
        isStep: true,
      };
      try {
        await limit(() => client.json(call, { ...options, signal }), signal);
        return true;
      } catch (error) {
        if (!(error instanceof APIError && error.status === 404)) throw error;
        if (tried >= ROUNDS) throw tooSlow();
      }
      await renew(old);
    }
  };

  let failure: unknown;
  const fail = (error: unknown) => {
    failure ??= error;
    stop.abort();
  };
  const sending = new Set<Promise<void>>();
  /** The memory of the parts that are through. It is used again, because the rest of it would be cleared away too late. */
  const free: Uint8Array[] = [];
  const digests: Uint8Array[] = [];
  try {
    if (!uploaded.upload) {
      // An earlier call with this key has sent it all. Was it this?
      const room = new Uint8Array(json.part_size);
      for (let at = 0; at < json.size; at += room.length) {
        const length = await file.read(room.subarray(0, json.size - at), signal);
        digests.push(await sha256Of(room.subarray(0, length)));
      }
      await file.end(signal);
      return checkSent(uploaded, digests, json.size);
    }
    const parts = [...uploaded.upload.parts].sort((a, b) => a.offset - b.offset);
    let there = parts.reduce((sum, { received, size }) => (received ? sum + size : sum), 0);
    const tell = () => workOf(options)?.progress("upload", there, json.size, uploaded.id);
    tell(); // more than 0 when an earlier try has sent some of them
    const places = Math.max(1, Math.min(AT_ONCE, Math.floor(HELD / json.part_size)));
    for (const { number, size: length } of parts) {
      while (sending.size >= places) await Promise.race(sending);
      if (failure !== undefined) break;
      const room = free.pop() ?? new Uint8Array(json.part_size);
      const body = room.subarray(0, await file.read(room.subarray(0, length), signal));
      // Before the last part goes: with that one the file would be complete, whatever else is in the stream.
      if (number === parts.at(-1)?.number) await file.end(signal);
      const digest = await sha256Of(body);
      digests.push(digest);
      const one = put(number, body, contentDigest(digest))
        .then((isSent) => {
          free.push(room);
          if (isSent) there += length;
          tell();
        }, fail)
        .finally(() => sending.delete(one));
      sending.add(one);
    }
  } catch (error) {
    fail(error);
  } finally {
    await Promise.all(sending);
    file.close();
  }
  if (failure !== undefined) throw failure;
  const look = { method: "GET", path: `/v1/files/${segment(uploaded.id)}`, patient, isStep: true };
  return checkSent(await client.json<FileObject>(look, options), digests, json.size);
};
