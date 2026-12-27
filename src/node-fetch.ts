// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { Buffer } from "node:buffer"; // no global in Supabase
import * as http from "node:http";
import * as https from "node:https";
import { Readable } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import * as tls from "node:tls";
import { NovitoraError } from "./errors.js";
import type { FetchLike } from "./runtime.js";

// Company networks send everything through a proxy, and many open the encryption with a certificate that only the
// system knows. Node's own `fetch` sees neither unless the program is started with special switches. This one takes the
// proxy from the usual variables (HTTPS_PROXY, HTTP_PROXY, NO_PROXY) and the certificates from the system.

type AgentOptions = https.AgentOptions & { proxyEnv?: NodeJS.ProcessEnv };

const usual: AgentOptions = { keepAlive: true, proxyEnv: process.env };
let plainAgent: http.Agent | undefined;
let secureAgent: https.Agent | undefined;
let withSystem = false;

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
    secureAgent = new https.Agent({ ...usual, ca });
  }
  return withSystem;
};

const once: FetchLike = (url, { method, headers, body, signal }) =>
  new Promise((resolve, reject) => {
    const secure = url.startsWith("https:");
    if (secure) secureAgent ??= new https.Agent(usual);
    else plainAgent ??= new http.Agent(usual as http.AgentOptions);
    const size = body === undefined ? undefined : typeof body === "string" ? Buffer.byteLength(body) : body.size;
    const sent = { ...headers, ...(size === undefined ? {} : { "content-length": String(size) }) };
    const request = (secure ? https : http).request(url, {
      method,
      headers: sent,
      agent: secure ? secureAgent : plainAgent,
      ...(signal ? { signal } : {}),
    });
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
        const stream = empty ? null : (Readable.toWeb(message) as unknown as ReadableStream<Uint8Array>);
        resolve(new Response(stream, { status, statusText: message.statusMessage ?? "", headers: received }));
      } catch (error) {
        // A status or a header that there cannot be. Thrown here it would end the whole program.
        message.destroy();
        reject(error);
      }
    });
    // An answer can come while the body is still on its way (too big, no key). Then the answer is what counts.
    request.on("error", (error) => {
      if (!answered) reject(error);
    });
    if (body === undefined || typeof body === "string") request.end(body);
    else {
      const source = Readable.fromWeb(body.stream() as unknown as NodeReadableStream);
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
