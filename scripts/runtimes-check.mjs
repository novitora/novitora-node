#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
// Usage: npm run build && node scripts/runtimes-check.mjs   (or: bun scripts/runtimes-check.mjs
//                                                             or: deno run -A scripts/runtimes-check.mjs)
// The README says that the library also runs in Bun and Deno. This sends files, fetches a result and checks a webhook
// with the built package there, against a small server of its own. Fails loudly on the first thing that is not right.
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { AbortError, fromPath, fromStream, Novitora, save, verifyWebhook } from "../dist/esm/node.js";
import { nodeWebhookHandler, webhookHandler } from "../dist/esm/webhook-handlers.js";

if (globalThis.Deno) delete globalThis.Buffer; // Supabase is a Deno without it
const MB = 1024 * 1024;
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const small = randomBytes(300_000);
const big = randomBytes(21 * MB);
const PART = 6 * MB;

const got = new Map();
let form;
let requests = 0;
const deleted = [];
const ranges = [];
let cut;
let packs = false;
let silent = 0;
const server = createServer(async (request, response) => {
  requests++;
  const chunks = [];
  try {
    for await (const chunk of request) chunks.push(chunk);
  } catch {
    return; // the client went away
  }
  const body = Buffer.concat(chunks);
  const json = (value) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(value));
  };
  const { pathname } = new URL(request.url, "http://localhost");
  if (pathname === "/v1/tools/silent") silent++;
  else if (pathname.startsWith("/parts/")) {
    got.set(Number(pathname.slice(7)), body);
    response.writeHead(200).end();
  } else if (pathname === "/v1/files/start-upload") {
    const { size } = JSON.parse(String(body));
    const parts = Array.from({ length: Math.ceil(size / PART) }, (_, i) => ({
      number: i + 1,
      offset: i * PART,
      size: Math.min(PART, size - i * PART),
      url: `${address}/parts/${i + 1}`,
      received: false,
    }));
    json({ id: "file_1", upload: { headers: {}, parts } });
  } else if (pathname === "/result" && packs) {
    response.writeHead(200, { "content-encoding": "gzip" }).end(gzipSync(small));
  } else if (pathname === "/result") {
    // The first answer breaks off when some of it has arrived.
    const from = Number(/^bytes=(\d+)-$/.exec(request.headers.range ?? "")?.[1] ?? 0);
    const rest = small.subarray(from);
    const headers = { etag: '"1"', "content-length": String(rest.length) };
    if (from) headers["content-range"] = `bytes ${from}-${small.length - 1}/${small.length}`;
    response.writeHead(from ? 206 : 200, headers);
    if (ranges.push(from) > 1) return void response.end(rest);
    response.write(rest.subarray(0, 100_000));
    cut = () => response.destroy();
  } else if (request.method === "DELETE") {
    deleted.push(pathname);
    response.writeHead(204).end();
  } else if (pathname === "/film") response.writeHead(200).end(big);
  else if (pathname.startsWith("/v1/files/")) json({ id: "file_1", upload: null });
  else {
    if (request.headers["content-type"]?.startsWith("multipart/")) form = body;
    json({
      id: "job_1",
      tool: "convert",
      status: "succeeded",
      output_count: 1,
      outputs: [{ id: "file_2", name: "result.bin", label: null, size: small.length }],
      download_url: `${address}/result`,
    });
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const address = `http://127.0.0.1:${server.address().port}`;
const folder = await mkdtemp(join(tmpdir(), "novitora-runtimes-"));
try {
  const events = [];
  const onEvent = (event) => events.push(event.type);
  const novitora = new Novitora({ apiKey: "nvt_live_eu_x", baseURL: address, onEvent });
  await writeFile(join(folder, "small.bin"), small);
  await writeFile(join(folder, "big.bin"), big);

  const job = await novitora.run("convert", { file: fromPath(join(folder, "small.bin")), to: "pdf" });
  assert.deepEqual(events, ["run", "call", "job", "run"], "a run is not told as it happened");
  assert.ok(form?.includes(small), `a small file did not arrive: the form has ${form?.length} bytes`);

  await novitora.run("convert", { file: fromPath(join(folder, "big.bin")), to: "pdf" });
  const whole = Buffer.concat([...got].sort(([a], [b]) => a - b).map(([, bytes]) => bytes));
  assert.equal(hash(whole), hash(big), "a big file did not arrive whole");

  // Files that are still on their way: from another server, and from a stream of Node.js.
  for (const [from, stream] of [
    ["a fetch", (await fetch(`${address}/film`)).body],
    ["a stream of Node.js", createReadStream(join(folder, "big.bin"))],
  ]) {
    got.clear();
    const file = fromStream(stream, { name: "film.bin", size: big.length });
    const done = await novitora.run("convert", { file, to: "pdf" }, { maxTotal: 60_000 });
    const all = Buffer.concat([...got].sort(([a], [b]) => a - b).map(([, bytes]) => bytes));
    assert.equal(hash(all), hash(big), `what came from ${from} did not arrive whole`);
    ranges.push(0); // no break in this one
    await save(novitora.download(done), `${folder}/streams/`, { thenDelete: true });
    assert.deepEqual(deleted.splice(0).sort(), ["/v1/files/file_1", "/v1/jobs/job_1"]);
    ranges.length = 0;
  }

  const received = [];
  for await (const chunk of (await novitora.download(job)).stream) {
    received.push(chunk);
    cut?.();
    cut = undefined;
  }
  assert.equal(hash(Buffer.concat(received)), hash(small), "the result did not arrive whole");
  assert.ok(ranges.length === 2 && ranges[1] > 0, `the download did not go on where it stopped: ${ranges}`);
  const path = await save(novitora.download(job), `${folder}/results/`);
  assert.equal(hash(await readFile(path)), hash(small), "the result was not saved whole");
  packs = true; // as something on the way may do, whatever the call asks for
  const unpacked = await save(novitora.download(job), `${folder}/unpacked/`);
  assert.equal(hash(await readFile(unpacked)), hash(small), "a result that came packed was not saved as it is");

  const before = requests;
  for (const wrong of [join(folder, "missing.bin"), folder]) {
    await assert.rejects(novitora.run("convert", { file: fromPath(wrong), to: "pdf" }), `${wrong} was taken as a file`);
  }
  assert.equal(requests, before, "something was sent although there was no file");

  const began = Date.now();
  const stopped = novitora.start("silent", {}, { signal: AbortSignal.timeout(300) });
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error("the call goes on")), 5000);
  });
  await assert.rejects(Promise.race([stopped, late]), AbortError, "a call that was stopped did not end");
  clearTimeout(timer);
  assert.ok(silent === 1 && Date.now() - began < 3000, `it was sent ${silent} times`);

  const secret = randomBytes(24);
  const body = '{"id":"evt_1","type":"job.succeeded","data":{}}';
  const time = Math.floor(Date.now() / 1000);
  const signature = createHmac("sha256", secret).update(`evt_1.${time}.${body}`).digest("base64");
  const headers = { "webhook-id": "evt_1", "webhook-timestamp": `${time}`, "webhook-signature": `v1,${signature}` };
  const event = await verifyWebhook(body, headers, { secret: `whsec_${secret.toString("base64")}` });
  assert.equal(event.id, "evt_1");

  const ran = [];
  const handlers = { "job.succeeded": (_, { id }) => ran.push(id) };
  const options = { secret: `whsec_${secret.toString("base64")}` };
  const web = webhookHandler(handlers, options);
  const hooks = createServer(nodeWebhookHandler(handlers, options));
  await new Promise((resolve) => hooks.listen(0, "127.0.0.1", resolve));
  const send = { method: "POST", headers, body };
  const answers = [];
  for (let i = 0; i < 2; i++) {
    answers.push((await web(new Request("http://localhost/", send))).status);
    answers.push((await fetch(`http://127.0.0.1:${hooks.address().port}/`, send)).status);
  }
  hooks.closeAllConnections();
  hooks.close();
  assert.deepEqual(
    [answers, ran],
    [
      [200, 200, 200, 200],
      ["evt_1", "evt_1"],
    ],
    "a webhook did not run once in each handler",
  );
} finally {
  await rm(folder, { recursive: true, force: true });
  server.closeAllConnections();
  server.close();
}
const { Bun, Deno } = globalThis;
console.log(
  `runtimes-check: ok on ${Bun ? `Bun ${Bun.version}` : Deno ? `Deno ${Deno.version.deno}` : `Node.js ${process.version}`}`,
);
