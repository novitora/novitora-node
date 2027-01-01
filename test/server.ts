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

interface Kept {
  id: string;
  name: string;
  size: number;
  part: number;
  parts: Map<number, Buffer>;
}

/**
 * A small API that keeps what it gets, for tests that ask what is there at the end. `before` sees each request first: true
 * means that it has answered, or broken off the connection, itself.
 */
export const store = async (
  before: (seen: Seen, response: ServerResponse, count: number) => unknown = () => false,
  results: Record<string, unknown>[] = [{ name: "r.pdf", label: null }],
  more: Record<string, unknown> = {},
) => {
  const files = new Map<string, Kept>();
  const jobs = new Map<string, Record<string, unknown>>();
  const starts: Seen[] = [];
  const keys = new Map<string, string>();
  let round = 0;
  const content = Buffer.from("the result");
  const once = (key: unknown, make: () => string): string => {
    const known = keys.get(String(key));
    if (known) return known;
    const id = make();
    keys.set(String(key), id);
    return id;
  };
  const keep = (name: string, size: number, part: number): string => {
    const id = `file_${files.size + 1}`;
    files.set(id, { id, name, size, part, parts: new Map() });
    return id;
  };
  const show = (file: Kept) => {
    const parts = Array.from({ length: Math.ceil(file.size / file.part) }, (_, i) => ({
      number: i + 1,
      offset: i * file.part,
      size: Math.min(file.part, file.size - i * file.part),
      url: `${server.url}/up/${round}/${file.id}/${i + 1}`,
      received: file.parts.has(i + 1),
    }));
    const isReady = file.parts.size === parts.length;
    const upload = isReady ? null : { method: "PUT", headers: {}, parts, expires_at: "" };
    const whole = createHash("sha256");
    for (const [, part] of [...file.parts].sort(([a], [b]) => a - b))
      whole.update(createHash("sha256").update(part).digest());
    return {
      id: file.id,
      name: file.name,
      label: null,
      url: null,
      status: isReady ? "ready" : "uploading",
      upload,
      // As the API: of a file that came in parts, and not before it is complete.
      sha256_parts: isReady && parts.length > 1 ? whole.digest("hex") : null,
    };
  };
  const server = await serve(async (request, response, count) => {
    if (await before(request, response, count)) return;
    const { method, headers } = request;
    const path = request.path.replace(/\?.*/, "");
    const key = headers["idempotency-key"];
    const [, , kind = "", id = "", rest] = path.split("/");
    if (path.startsWith("/up/")) {
      const [, , , file = "", number] = path.split("/");
      files.get(file)?.parts.set(Number(number), request.body);
      return void response.writeHead(200).end();
    }
    if (path.startsWith("/d/")) {
      return void response.writeHead(200, { "content-length": content.length, etag: etagOf(content) }).end(content);
    }
    if (path === "/v1/files/start-upload") {
      const { name, size, part_size } = JSON.parse(String(request.body));
      round++;
      return json(response, 201, show(files.get(once(key, () => keep(name, size, part_size ?? size))) as Kept));
    }
    if (path === "/v1/files") {
      const made = once(key, () => keep("small", request.body.length, request.body.length));
      files.get(made)?.parts.set(1, request.body);
      return json(response, 201, show(files.get(made) as Kept));
    }
    if (path.startsWith("/v1/tools/")) {
      starts.push(request);
      const made = once(key, () => {
        const id = `job_${jobs.size + 1}`;
        const outputs = results.map((one, i) => ({ id: `file_${id.slice(4)}out${i}`, ...one }));
        jobs.set(id, {
          ...job("succeeded", {
            outputs,
            output_count: outputs.length,
            download_url: `${server.url}/d/r`,
            warnings: [],
          }),
          input_count: 1,
          inputs: [],
          ...more,
          id,
        });
        return id;
      });
      return json(response, 201, jobs.get(made));
    }
    if (kind !== "jobs" && kind !== "files") return json(response, 404, failure("not_found"));
    const here = kind === "jobs" ? jobs.get(id) : files.get(id) && show(files.get(id) as Kept);
    if (method === "DELETE") {
      if (kind === "jobs") jobs.delete(id);
      else files.delete(id);
      return void response.writeHead(204).end();
    }
    if (rest === "outputs")
      return json(response, 200, { data: here && "outputs" in here ? here.outputs : [], next_cursor: null });
    return here ? json(response, 200, here) : json(response, 404, failure("not_found"));
  });
  const bytesOf = (id: string): Buffer =>
    Buffer.concat([...(files.get(id)?.parts ?? [])].sort(([a], [b]) => a - b).map(([, bytes]) => bytes));
  return { ...server, files, jobs, starts, bytesOf };
};
