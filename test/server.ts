// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface Seen {
  method: string;
  path: string;
  headers: IncomingMessage["headers"];
  body: Buffer;
}
export type Answer = (request: Seen, response: ServerResponse, count: number) => unknown;

/** A server whose answers a test writes itself. It keeps every request it got. */
export const serve = async (answer: Answer) => {
  const seen: Seen[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    try {
      for await (const chunk of request) chunks.push(chunk as Buffer);
    } catch {
      return;
    }
    const one = {
      method: request.method ?? "",
      path: request.url ?? "",
      headers: request.headers,
      body: Buffer.concat(chunks),
    };
    seen.push(one);
    await answer(one, response, seen.length);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url,
    seen,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
};

export const json = (response: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
  response.writeHead(status, { "content-type": "application/json", ...headers });
  response.end(JSON.stringify(body));
};
export const failure = (code: string, retryable = false) => ({
  error: {
    code,
    message: `about ${code}`,
    param: null,
    retryable,
    docs_url: "https://novitora.com/docs",
    request_id: "req_1",
  },
});
export const job = (status: string, more: Record<string, unknown> = {}) => ({
  id: "job_1",
  tool: "convert",
  status,
  outputs: [],
  output_count: 0,
  download_url: null,
  data: null,
  error: null,
  ...more,
});
export const etagOf = (bytes: Uint8Array): string =>
  `"${createHash("sha256").update(bytes).digest("hex").slice(0, 16)}"`;
export const batch = (status: string, more: Record<string, unknown> = {}) => ({
  id: "batch_1",
  tool: "convert",
  status,
  counts: { total: 1, queued: 0, running: 0, succeeded: 1, failed: 0, canceled: 0 },
  failures: [],
  download_url: null,
  ...more,
});
