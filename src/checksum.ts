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
  const primes: number[] = [];
  for (let n = 2; primes.length < 64; n++) if (primes.every((prime) => n % prime)) primes.push(n);
  const fractions = (root: (n: number) => number) => Int32Array.from(primes, (n) => ((root(n) % 1) * 2 ** 32) | 0);
  constants = { h: fractions(Math.sqrt).slice(0, 8), k: fractions(Math.cbrt) };
  return constants;
};

const rotr = (value: number, bits: number): number => (value >>> bits) | (value << (32 - bits));
const viewOf = ({ buffer, byteOffset, length }: Uint8Array): DataView => new DataView(buffer, byteOffset, length);

/** Incremental SHA-256 in plain JavaScript, for browsers and Workers where WebCrypto has no streaming hash. */
export const jsSha256 = (): Hasher => {
  const { h: init, k } = shaConstants();
  const state = init.slice();
  const buf = new Uint8Array(64);
  const rest = viewOf(buf);
  const w = new Int32Array(64);
  let len = 0;

  const compress = (view: DataView, at: number): void => {
    let [a, b, c, d, e, f, g, h] = state as unknown as [number, number, number, number, number, number, number, number];
    for (let i = 0; i < 64; i++) {
      if (i < 16) w[i] = view.getInt32(at + i * 4);
      else {
        const x = w[i - 15] as number;
        const y = w[i - 2] as number;
        w[i] =
          (w[i - 16] as number) +
          (rotr(x, 7) ^ rotr(x, 18) ^ (x >>> 3)) +
          (w[i - 7] as number) +
          (rotr(y, 17) ^ rotr(y, 19) ^ (y >>> 10));
      }
      const t1 =
        (h + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + (k[i] as number) + (w[i] as number)) | 0;
      const t2 = (rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c));
      h = g;
      g = f;
      f = e;
      e = (d + t1) | 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) | 0;
    }
    [a, b, c, d, e, f, g, h].forEach((value, i) => {
      (state[i] as number) += value;
    });
  };

  const update = (chunk: Uint8Array): void => {
    const pos = len % 64;
    len += chunk.length;
    let i = 0;
    if (pos > 0) {
      i = Math.min(64 - pos, chunk.length);
      buf.set(chunk.subarray(0, i), pos);
      if (pos + i < 64) return;
      compress(rest, 0);
    }
    const view = viewOf(chunk);
    for (; i + 64 <= chunk.length; i += 64) compress(view, i);
    buf.set(chunk.subarray(i));
  };
  return {
    update,
    digest(): Uint8Array {
      // A 1, as many zeros as it takes, and the length in bits as the last 8 of a block.
      const end = new Uint8Array(72 - ((len + 8) % 64));
      end[0] = 0x80;
      viewOf(end).setBigUint64(end.length - 8, BigInt(len) * 8n);
      update(end);
      const out = new Uint8Array(32);
      state.forEach((value, i) => {
        viewOf(out).setInt32(i * 4, value);
      });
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

/** Streams a Blob through SHA-256. */
export const sha256OfBlob = async (blob: Blob): Promise<Uint8Array> => {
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
 * Falls back to comparing `size` when the server did not include a comparable checksum.
 */
export const matchesFile = (
  uploaded: FileObject,
  whole: Uint8Array | undefined,
  parts: readonly Uint8Array[],
  size: number,
): boolean => {
  const serverSha = hexSha256(uploaded.sha256);
  const serverParts = hexSha256(uploaded.sha256_parts);
  if (serverSha && whole) return serverSha === hexOf(whole);
  if (serverParts && parts[0]) return serverParts === partsSha256(parts);
  return typeof uploaded.size !== "number" || uploaded.size === size;
};
