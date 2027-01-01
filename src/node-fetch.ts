// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { Buffer } from "node:buffer"; // no global in Supabase
import * as http from "node:http";
import * as https from "node:https";
import { type Duplex, pipeline, Readable } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import * as tls from "node:tls";
import * as zlib from "node:zlib";
import { NovitoraError } from "./errors.js";
import { type FetchLike, inDeno, runtime } from "./runtime.js";

// Company networks send everything through a proxy, and many open the encryption with a certificate that only the
// system knows. Node's own `fetch` sees neither unless the program is started with special switches. This one takes the
// proxy from the usual variables (HTTPS_PROXY, HTTP_PROXY, NO_PROXY) and the certificates from the system.

type AgentOptions = https.AgentOptions & { proxyEnv?: NodeJS.ProcessEnv };

const usual: AgentOptions = { keepAlive: true, proxyEnv: process.env };
let plainAgent: http.Agent | undefined;
let secureAgent: https.Agent | undefined;
let withSystem = false;

/**
 * Many networks forget a connection that was quiet for some minutes, and tell neither side. What is sent into it gets no
 * answer, not even an error. So one that was not used for this long is not used again.
 */
const QUIET_MS = 20_000;
/** When each connection was used last. By the clock of the system: another one can stand still while a server sleeps. */
const used = new WeakMap<object, number>();

const watched = <Agent extends http.Agent>(agent: Agent): Agent => {
  const keep = agent.keepSocketAlive;
  // Called when a request is through.
  agent.keepSocketAlive = (socket) => {
    used.set(socket, Date.now());
    return keep.call(agent, socket);
  };
  return agent;
};

/** Closes the connections that nobody uses now, and that were quiet for longer than `ms`. */
const closeQuiet = (agent: http.Agent, ms: number): void => {
  for (const sockets of Object.values(agent.freeSockets ?? {}))
    for (const socket of [...(sockets ?? [])]) {
      const last = used.get(socket);
      if (last !== undefined && Math.abs(Date.now() - last) >= ms) socket.destroy();
    }
};

/** What Node says when it does not know who signed a certificate. */
const UNKNOWN_SIGNER = new Set([
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
]);

/** Reading the system's certificates can take a moment, so it is done only when the usual ones were not enough. */
const useSystemCertificates = (): boolean => {
  if (!withSystem && typeof tls.getCACertificates === "function") {
    withSystem = true;
    const ca = [...tls.getCACertificates("default"), ...tls.getCACertificates("system")];
    secureAgent = watched(new https.Agent({ ...usual, ca }));
  }
  return withSystem;
};

/** A part of a stream is bytes, not a Blob: see `sendable()` in `transport.ts`. */
const isBytes = (body: unknown): body is Uint8Array => body instanceof Uint8Array;

/** Piece by piece, because an encrypted connection makes a copy of all that it is given at once. */
function* slices(bytes: Uint8Array): Generator<Uint8Array> {
  for (let at = 0; at < bytes.length; at += SLICE) yield bytes.subarray(at, at + SLICE);
}
const SLICE = 64 * 1024;

const sizeOf = (body: string | Blob | undefined): number | undefined => {
  if (body === undefined || typeof body !== "string") return isBytes(body) ? body.length : body?.size;
  return Buffer.byteLength(body);
};

/** `zstd` only since Node.js 22.15. */
const UNPACK = new Map<string, (() => Duplex) | undefined>([
  ["gzip", zlib.createGunzip],
  ["deflate", zlib.createInflate],
  ["br", zlib.createBrotliDecompress],
  ["zstd", zlib.createZstdDecompress],
]);
/** The bytes as they were before something on the way packed them. Every other `fetch` does this by itself, but not always Deno's. */
const unpacked = (packed: Readable, encoding: string | null | undefined): Readable => {
  const codings = (encoding ?? "").toLowerCase().split(/[\s,]+/);
  let bytes = packed;
  for (const coding of codings.filter((one) => one && one !== "identity").reverse()) {
    const unpack = UNPACK.get(coding);
    if (!unpack) throw new Error(`the answer came packed as ${JSON.stringify(coding)}, which cannot be unpacked`);
    bytes = pipeline(bytes, unpack(), () => {}); // whoever reads it hears of an error
  }
  return bytes;
};

const once: FetchLike = (url, { method, headers, body, signal }) =>
  new Promise((resolve, reject) => {
    const secure = url.startsWith("https:");
    if (secure) secureAgent ??= watched(new https.Agent(usual));
    else plainAgent ??= watched(new http.Agent(usual as http.AgentOptions));
    const agent = (secure ? secureAgent : plainAgent) as http.Agent;
    closeQuiet(agent, QUIET_MS);
    const size = sizeOf(body);
    const request = (secure ? https : http).request(url, {
      method,
      agent,
      ...(signal ? { signal } : {}),
    });
    // Not among the options above: with NODE_DEBUG=net Node.js prints those, and the key would stand in the log.
    for (const [name, value] of Object.entries(headers)) request.setHeader(name, value);
    if (size !== undefined) request.setHeader("content-length", size);
    let answered = false;
    request.once("response", (message) => {
      answered = true;
      const status = message.statusCode ?? 0;
      try {
        const received = new Headers();
        for (let i = 0; i + 1 < message.rawHeaders.length; i += 2) {
          received.append(message.rawHeaders[i] as string, message.rawHeaders[i + 1] as string);
        }
        const empty = method === "HEAD" || status === 204 || status === 205 || status === 304;
        if (empty) message.resume();
        const stream = empty
          ? null
          : (Readable.toWeb(
              unpacked(message, message.headers["content-encoding"]),
            ) as unknown as ReadableStream<Uint8Array>);
        resolve(new Response(stream, { status, statusText: message.statusMessage ?? "", headers: received }));
      } catch (error) {
        // A status or a header that there cannot be, or bytes that nobody can read. Thrown here it would end the whole program.
        message.destroy();
        reject(error);
      }
    });
    // An answer can come while the body is still on its way (too big, no key). Then the answer is what counts.
    request.on("error", (error) => {
      if (answered) return;
      // The others can be dead for the same reason, and the next try would take one of them.
      closeQuiet(agent, 0);
      reject(error);
    });
    if (body === undefined || typeof body === "string") request.end(body);
    else {
      const source = isBytes(body)
        ? Readable.from(slices(body), { objectMode: false })
        : Readable.fromWeb(body.stream() as unknown as NodeReadableStream);
      source.on("error", (error) => request.destroy(error));
      request.on("close", () => source.destroy());
      source.pipe(request);
    }
  });

export const nodeFetch: FetchLike = async (url, init) => {
  const knewSystem = withSystem;
  try {
    return await once(url, init);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    // Without Node's words: they repeat the address, and the password too when a / stands in it.
    if (code === "ERR_PROXY_INVALID_CONFIG")
      throw new NovitoraError(
        "The address of the proxy in HTTPS_PROXY or HTTP_PROXY cannot be used. In a password %2F stands for / and %40 for @.",
      );
    // The encryption was never set up, so nothing of the request has left this machine.
    if (!knewSystem && code && UNKNOWN_SIGNER.has(code) && useSystemCertificates()) return once(url, init);
    throw error;
  }
};

/** What to look at, for the faults that are not on our side. */
const ADVICE: [codes: RegExp, advice: string][] = [
  [/^(ENOTFOUND|EAI_AGAIN)$/, "Check the name, and whether this machine can look names up"],
  [
    /^(ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|EHOSTDOWN|ETIMEDOUT)$/,
    "Check whether this machine may go there, and HTTPS_PROXY if your network has a proxy",
  ],
  [
    /CERT|^UNABLE_TO_/,
    "Your network may open the encryption: add its certificate to the system, or name its file in NODE_EXTRA_CA_CERTS",
  ],
];
export const nodeReason = (cause: unknown): string => {
  let inner = cause instanceof Error && cause.cause instanceof Error ? cause.cause : cause;
  // A name with several addresses fails with a list, which says nothing itself.
  if (inner instanceof AggregateError && !inner.message) inner = inner.errors[0];
  if (!(inner instanceof Error)) return ".";
  const { code } = inner as { code?: unknown };
  const reason = inner.message.trim() || (isText(code) ? code : "");
  const advice = isText(code) ? ADVICE.find(([codes]) => codes.test(code))?.[1] : undefined;
  return `${reason && `: ${reason}`}${advice ? `. ${advice}.` : reason ? "" : "."}`;
};

const isText = (value: unknown): value is string => typeof value === "string";

/**
 * Deno's own `fetch`. A call that names an encoding itself, as a download does, gets packed bytes there as they came, and
 * the header with them. Before Deno 2.8 they come unpacked, and without the header.
 */
const denoFetch: FetchLike = async (url, init) => {
  const response = await fetch(url, init);
  const encoding = response.headers.get("content-encoding");
  if (!init.headers["accept-encoding"] || !encoding || !response.body) return response;
  const packed = Readable.fromWeb(response.body as NodeReadableStream);
  try {
    const bytes = Readable.toWeb(unpacked(packed, encoding)) as unknown as ReadableStream<Uint8Array>;
    const { status, statusText, headers } = response;
    return new Response(bytes, { status, statusText, headers });
  } catch (error) {
    packed.destroy(); // nobody can unpack it, and it would stay open
    throw error;
  }
};

/**
 * Makes `nodeFetch` the one that the library sends with. Not in Deno, where only its own `fetch` can be relied on when a
 * call is stopped or its answer gets lost. And only where an answer can be made at all: the made-up browser of Jest has no
 * `Response`, and there the library says that it needs a `fetch`.
 */
export const sendWithNode = (): void => {
  if (typeof Response === "function") runtime.fetch = inDeno() ? denoFetch : nodeFetch;
};
