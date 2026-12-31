// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import type { components } from "./generated/openapi.js";
import { type Hasher, runtime } from "./runtime.js";

type FileObject = components["schemas"]["FileObject"];

const REPR_DIGEST = /(?:^|,)\s*sha-256=:([A-Za-z0-9+/]{43}=):\s*(?:;[^,]*)?(?=,|$)/;

/** First 64 primes: their fractional cube roots are SHA-256 round constants, square roots of the first 8 its IV. */
let constants: { h: Int32Array; k: Int32Array } | undefined;
const shaConstants = () => {
  if (constants) return constants;
  const h = new Int32Array(8);
  const k = new Int32Array(64);
  for (let n = 2, count = 0; count < 64; n++) {
    let prime = true;
    for (let d = 2; d * d <= n; d++) {
      if (n % d === 0) {
        prime = false;
        break;
      }
    }
    if (!prime) continue;
    if (count < 8) h[count] = ((Math.sqrt(n) % 1) * 0x100000000) | 0;
    k[count++] = ((Math.cbrt(n) % 1) * 0x100000000) | 0;
  }
  constants = { h, k };
  return constants;
};

const rotr = (value: number, bits: number): number => (value >>> bits) | (value << (32 - bits));

/** Incremental SHA-256 in plain JavaScript, for browsers and Workers where WebCrypto has no streaming hash. */
export const jsSha256 = (): Hasher => {
  const { h: init, k } = shaConstants();
  const state = new Int32Array(init);
  const buf = new Uint8Array(64);
  const w = new Int32Array(64);
  let pos = 0;
  let len = 0;

  const compress = (bytes: Uint8Array, at: number): void => {
    for (let i = 0; i < 16; i++) {
      const o = at + i * 4;
      w[i] =
        ((bytes[o] as number) << 24) |
        ((bytes[o + 1] as number) << 16) |
        ((bytes[o + 2] as number) << 8) |
        (bytes[o + 3] as number);
    }
    for (let i = 16; i < 64; i++) {
      const a = w[i - 15] as number;
      const b = w[i - 2] as number;
      w[i] =
        ((w[i - 16] as number) +
          (rotr(a, 7) ^ rotr(a, 18) ^ (a >>> 3)) +
          (w[i - 7] as number) +
          (rotr(b, 17) ^ rotr(b, 19) ^ (b >>> 10))) |
        0;
    }
    let [a, b, c, d, e, f, g, h] = state as unknown as [number, number, number, number, number, number, number, number];
    for (let i = 0; i < 64; i++) {
      const t1 =
        (h + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + (k[i] as number) + (w[i] as number)) | 0;
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
      h = g;
      g = f;
      f = e;
      e = (d + t1) | 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) | 0;
    }
    const next = [a, b, c, d, e, f, g, h];
    for (let i = 0; i < 8; i++) state[i] = ((state[i] as number) + (next[i] as number)) | 0;
  };

  return {
    update(chunk: Uint8Array): void {
      len += chunk.length;
      let i = 0;
      if (pos > 0) {
        const take = Math.min(64 - pos, chunk.length);
        buf.set(chunk.subarray(0, take), pos);
        pos += take;
        i += take;
        if (pos === 64) {
          compress(buf, 0);
          pos = 0;
        }
      }
      while (i + 64 <= chunk.length) {
        compress(chunk, i);
        i += 64;
      }
      if (i < chunk.length) {
        buf.set(chunk.subarray(i), pos);
        pos += chunk.length - i;
      }
    },
    digest(): Uint8Array {
      buf[pos++] = 0x80;
      if (pos > 56) {
        buf.fill(0, pos);
        compress(buf, 0);
        pos = 0;
      }
      buf.fill(0, pos, 56);
      const view = new DataView(buf.buffer);
      view.setUint32(56, Math.floor(len / 0x20000000), false);
      view.setUint32(60, (len << 3) >>> 0, false);
      compress(buf, 0);
      const out = new Uint8Array(32);
      const outView = new DataView(out.buffer);
      for (let i = 0; i < 8; i++) outView.setUint32(i * 4, state[i] as number, false);
      return out;
    },
  };
};

export const createHasher = (): Hasher => (runtime.hasher ? runtime.hasher() : jsSha256());

export const hexOf = (bytes: Uint8Array): string =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

export const hexSha256 = (value: unknown): string | null =>
  typeof value === "string" ? value.trim().toLowerCase() || null : null;

/** RFC 9530 `Content-Digest` header value for a 32-byte SHA-256 digest. */
export const contentDigest = (digest: Uint8Array): string => `sha-256=:${btoa(String.fromCharCode(...digest))}:`;

/** The SHA-256 hex digest from an RFC 9530 `Repr-Digest` header, or null when absent or unreadable. */
export const reprDigest = (header: string | null): string | null => {
  const found = header ? REPR_DIGEST.exec(header) : null;
  if (!found) return null;
  try {
    const raw = atob(found[1] as string);
    if (raw.length !== 32 || btoa(raw) !== found[1]) return null;
    return hexOf(Uint8Array.from(raw, (ch) => ch.charCodeAt(0)));
  } catch {
    return null;
  }
};

/** Streams a Blob through SHA-256, using the native hasher in Node.js or WebCrypto for small Blobs in browsers. */
export const sha256OfBlob = async (blob: Blob): Promise<Uint8Array> => {
  if (
    !runtime.hasher &&
    typeof crypto !== "undefined" &&
    typeof crypto.subtle?.digest === "function" &&
    blob.size <= 64 * 1024 * 1024
  ) {
    return new Uint8Array(await crypto.subtle.digest("SHA-256", await blob.arrayBuffer()));
  }
  const hasher = createHasher();
  const reader = blob.stream().getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      hasher.update(value);
    }
  } finally {
    reader.releaseLock();
  }
  return hasher.digest();
};

/** The SHA-256 hex digest of concatenated 32-byte part digests, in part order. */
export const partsSha256 = (digests: readonly Uint8Array[]): string => {
  const hasher = createHasher();
  for (const digest of digests) hasher.update(digest);
  return hexOf(hasher.digest());
};

/** Whether the API object carries a checksum field to verify. */
export const hasChecksum = (uploaded: FileObject): boolean =>
  hexSha256(uploaded.sha256) !== null || hexSha256(uploaded.sha256_parts) !== null;

/**
 * Whether a `FileObject` from the API matches our locally computed checksums.
 * Returns true when the server did not include a comparable checksum.
 */
export const matchesFile = (
  uploaded: FileObject,
  whole: Uint8Array | null,
  parts: readonly Uint8Array[] | null,
): boolean => {
  const serverSha = hexSha256(uploaded.sha256);
  const serverParts = hexSha256(uploaded.sha256_parts);
  if (serverSha !== null && whole !== null) return serverSha === hexOf(whole);
  if (serverParts !== null && parts !== null) return serverParts === partsSha256(parts);
  if (serverSha !== null && parts !== null && parts.length === 1) return serverSha === hexOf(parts[0] as Uint8Array);
  return true;
};
