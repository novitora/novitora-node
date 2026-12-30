// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { readFileSync } from "node:fs";
import { inspect } from "node:util";
import { type Context, context, SpanKind, SpanStatusCode, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openEvents } from "../src/events.js";
import { type CallEvent, errorReport, Novitora, type NovitoraEvent, VERSION } from "../src/node.js";
import { openTelemetry } from "../src/otel.js";
import { type Answer, batch, etagOf, failure, job, json, serve } from "./server.js";

const KEY = "nvt_live_eu_Aa1Bb2Cc3";
/** Whatever of these comes out is one too many. */
const SECRETS = /nvt_|whsec_|token=|secret|plan\.mov|order-77|https?:/i;
let close: (() => Promise<void>) | undefined;
const setup = async (answer: Answer, options = {}) => {
  const server = await serve(answer);
  close = server.close;
  const events: NovitoraEvent[] = [];
  const onEvent = (event: NovitoraEvent) => void events.push(event);
  return { ...server, events, novitora: new Novitora({ apiKey: KEY, baseURL: server.url, onEvent, ...options }) };
};
beforeEach(() => {
  const real = globalThis.setTimeout;
  vi.stubGlobal("setTimeout", ((run: () => void, ms = 0) =>
    real(run, ms >= 10_000 ? ms : ms / 100)) as typeof setTimeout);
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await close?.();
  close = undefined;
});

// A big file goes up in two parts, the answer to the start gets lost, the job is slow, the API is busy once, and the
// result breaks off in the middle. The library for Python has the same scenario and the same list of events.
const MB = 1024 * 1024;
const RESULT = Buffer.alloc(3000, "r");
const story = (): Answer => {
  let starts = 0;
  let reads = 0;
  let downloads = 0;
  let firstPart: (() => void) | undefined;
  const isFirstPartDone = new Promise<void>((resolve) => {
    firstPart = resolve;
  });
  return async ({ method, path, headers }, response) => {
    const own = `http://${headers.host}`;
    const id = { "request-id": "req_4c1Fb0" };
    const upload = {
      headers: {},
      parts: [0, 1].map((n) => ({
        url: `${own}/put/${n}?token=secret`,
        offset: n * 11 * MB,
        size: 11 * MB,
        received: false,
      })),
    };
    const done = { outputs: [{ id: "file_2", name: "secret-plan.mp4", label: null, size: 3000 }], output_count: 1 };
    if (path === "/v1/files/start-upload") return json(response, 201, { id: "file_1", upload }, id);
    if (path.startsWith("/put/0")) {
      response.writeHead(200).end();
      return setTimeout(() => firstPart?.(), 5000);
    }
    if (path.startsWith("/put/1")) {
      await isFirstPartDone;
      return response.writeHead(200).end();
    }
    if (path === "/v1/files/file_1") return json(response, 200, { id: "file_1", name: "secret-plan.mov" }, id);
    if (method === "POST") return ++starts === 1 ? response.destroy() : json(response, 201, job("queued"), id);
    if (path.startsWith("/v1/jobs/")) {
      reads++;
      if (reads === 2) return json(response, 503, failure("temporarily_unavailable", true), { "retry-after": "1" });
      const link = { download_url: `${own}/get/secret-plan.mp4?token=secret` };
      return json(response, 200, reads < 4 ? job("running") : job("succeeded", { ...done, ...link }), id);
    }
    const mark = { etag: etagOf(RESULT), "content-type": "video/mp4" };
    if (++downloads === 1) {
      response.writeHead(200, { ...mark, "content-length": "3000" }).write(RESULT.subarray(0, 1000));
      return setTimeout(() => response.destroy(), 5000);
    }
    const from = Number(/bytes=(\d+)/.exec(headers.range ?? "")?.[1]);
    const range = { "content-range": `bytes ${from}-2999/3000`, "content-length": String(3000 - from) };
    return response.writeHead(206, { ...mark, ...range }).end(RESULT.subarray(from));
  };
};
const tellIt = async (novitora: Novitora): Promise<number> => {
  const file = new File([new Uint8Array(22 * MB)], "secret-plan.mov");
  const input = { file, to: "mp4", reference: "order-77" };
  const done = await novitora.run("convert", input, { idempotencyKey: "order-77-secret" });
  return (await (await novitora.download(done)).bytes()).length;
};
/** Times and hosts differ from run to run, and numbers count on over all clients. */
const plain = (events: NovitoraEvent[]): Record<string, unknown>[] => {
  const seen = new Map<string, number>();
  const nth = (kind: string, value: number) => {
    const all = [...seen.keys()].filter((one) => one.startsWith(kind));
    const key = `${kind}${value}`;
    if (!seen.has(key)) seen.set(key, all.length + 1);
    return seen.get(key);
  };
  return events.map((one) => {
    const event: Record<string, unknown> = { ...one };
    for (const name of ["ms", "wait_ms"]) {
      if (!(name in event)) continue;
      expect(event[name]).toBeTypeOf("number");
      event[name] = "a time";
    }
    if (event.host) event.host = (event.host as string).replace(/\d+$/, "…");
    event.run = nth("run", event.run as number);
    if (event.call_id) event.call_id = nth("call", event.call_id as number);
    return event;
  });
};
const EXPECTED = JSON.parse(readFileSync(new URL("fixtures/events.json", import.meta.url), "utf8"));

it("a big upload, a lost answer, a slow job and a broken download are told once each, in their order", async () => {
  vi.stubEnv("NOVITORA_LOG", "debug");
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const { novitora, events } = await setup(story());
  expect(await tellIt(novitora)).toBe(3000);
  expect(plain(events)).toEqual(EXPECTED);
  expect(JSON.stringify(events)).not.toMatch(SECRETS);

  const lines = log.mock.calls.map(([line]) => String(line));
  expect(lines).toHaveLength(events.length);
  expect(lines.join("\n")).not.toMatch(SECRETS);
  expect(lines.find((line) => line.includes(" retry "))).toMatch(
    /^\d{4}-\d\d-\d\dT\S+Z novitora run=\d+ retry call="POST \/v1\/tools\/convert" call_id=\d+ host=127\.0\.0\.1:\d+ attempt=2 reason=connection_lost wait_ms=\d+ ms=\d+$/,
  );
});

it.each([
  [
    "throws",
    () => {
      throw new Error(KEY);
    },
  ],
  ["fails later", async () => Promise.reject(new Error(KEY))],
])("a function that %s changes nothing, and that is said once, without its words", async (_, onEvent) => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const { novitora } = await setup(story(), { onEvent });
  expect(await tellIt(novitora)).toBe(3000);
  expect(warn).toHaveBeenCalledTimes(1);
  expect(warn.mock.calls[0]?.[0]).toContain("onEvent function threw (Error)");
  expect(String(warn.mock.calls)).not.toMatch(SECRETS);
});

it.each([
  [
    "is slow",
    () => {
      for (const until = performance.now() + 30; performance.now() < until; );
    },
  ],
  ["never ends", () => new Promise<void>(() => {})],
])("a function that %s starts nothing twice and loses nothing", async (_, onEvent) => {
  const { novitora, seen } = await setup(story(), { onEvent });
  expect(await tellIt(novitora)).toBe(3000);
  // The second is the repeat after the lost answer, with the same key: the API does the work once.
  const starts = seen.filter(({ path }) => path.startsWith("/v1/tools/convert"));
  expect(starts.map(({ headers }) => headers["idempotency-key"])).toEqual(["order-77-secret", "order-77-secret"]);
});

it("nothing is said when nobody asked", async () => {
  const said = (["log", "info", "debug", "warn", "error"] as const).map((name) => vi.spyOn(console, name));
  const { novitora } = await setup(story(), { onEvent: undefined });
  expect(await tellIt(novitora)).toBe(3000);
  for (const one of said) expect(one).not.toHaveBeenCalled();
});

it("what a server or a caller puts into an address, a code or an id does not come out", async () => {
  const bad = failure(KEY);
  // Not the key that was sent: that one is taken out of every answer before.
  Object.assign(bad.error, { request_id: "req_whsec_Dd4Ee5" });
  const { novitora, events } = await setup((_, response) => json(response, 404, bad, { "request-id": KEY }));
  const error = await novitora.jobs.get("secret plan.mov").catch((e) => e);
  await novitora.request("GET", "/v1/jobs/order-77/secret?token=secret").catch(() => {});
  await novitora.batches.get("order-77").catch(() => {});
  await novitora.batches.cancel("order-77").catch(() => {});
  await novitora.run("secret-plan.mov", { file: "https://example.com/?token=secret" }).catch(() => {});
  expect(events.map((event) => ("call" in event ? event.call : event.type))).toEqual([
    "GET /v1/jobs/{id}",
    "GET /v1/jobs/{id}/{id}",
    "GET /v1/batches/{id}",
    "POST /v1/batches/{id}/cancel",
    "run",
    "POST /v1/tools/{id}",
    "run",
  ]);
  expect(events.at(-1)).toMatchObject({ tool: "{id}" });
  expect(JSON.stringify([events, errorReport(error)])).not.toMatch(SECRETS);
});

it("an error becomes a report without a link, a name or a word of its own", async () => {
  const { novitora, url } = await setup((_, response, count) =>
    count < 3
      ? response.destroy()
      : json(response, 502, { error: { ...failure("bad_gateway", true).error, message: KEY } }),
  );
  const input = { file: new File(["x"], "secret-plan.mov"), to: "pdf" };
  const error = await novitora.run("convert", input).catch((e) => e);
  expect(errorReport(error)).toEqual({
    library: "novitora-node",
    version: VERSION,
    runtime: expect.stringMatching(/^Node\.js\/\d+\.\S+; \w+ \w+$/),
    error: "ServerError",
    code: "bad_gateway",
    status: 502,
    request_id: "req_1",
    call: "POST /v1/tools/convert",
    attempts: 3,
    ms: expect.any(Number),
  });
  // What stands on the error for that is not shown with it, in no form: the link to a result, whole or as an address of
  // the API's own, and what a caller asked for. The answer of a browser's `fetch` names its address too.
  const named = async (address: string) =>
    Object.defineProperty(Response.json({}, { status: 502 }), "url", { value: address });
  for (const fetch of [undefined, named]) {
    const client = new Novitora({ apiKey: KEY, baseURL: url, fetch });
    const work = {
      "GET {result}": () => client.download({ id: "file_1", url: `${url}/get?token=secret` } as never),
      "GET /{id}": () => client.download({ id: "file_1", url: "/get?token=secret" } as never),
      "GET /v1/jobs/{id}": () => client.request("GET", "/v1/jobs/secret-plan.mov?token=secret"),
    };
    for (const [call, begin] of Object.entries(work)) {
      const gone = await Promise.resolve(begin()).catch((e) => e);
      expect(errorReport(gone)).toMatchObject({ call, status: 502 });
      expect(inspect(gone, { showHidden: true, depth: 9 })).not.toMatch(/token=|secret-plan/);
    }
  }

  const dates = { created_at: "2026-12-29T10:00:00Z", finished_at: "2026-12-29T10:00:04Z" };
  const failed = await setup((_, response) =>
    json(response, 201, job("failed", { ...dates, error: failure("password_required").error })),
  );
  const why = errorReport(await failed.novitora.run("convert", input).catch((e) => e));
  expect(why).toMatchObject({ error: "JobFailedError", code: "password_required", job_id: "job_1", ms: 4000 });
  expect(failed.events.at(-1)).toMatchObject({
    type: "run",
    state: "failed",
    job_id: "job_1",
    error: "JobFailedError",
  });
  expect(errorReport(new TypeError("secret"))).toMatchObject({ error: "TypeError", version: VERSION });
});

it("no try is told that was never made", async () => {
  vi.unstubAllGlobals(); // by the real clock
  const waitFor = async (answer: Answer, work: (client: Novitora) => Promise<unknown>) => {
    const { novitora, events } = await setup(answer);
    await work(novitora).catch(() => {});
    await close?.();
    return events.map(({ type, ...rest }) => {
      const { attempts, status, error } = rest as Partial<CallEvent>;
      return [type, attempts, status, error];
    });
  };
  // The caller's time is over before the next try.
  const inTime = (client: Novitora) => client.wait(job("running") as never, { maxWait: 300 });
  const busy: Answer = (_, response) => json(response, 503, failure("busy", true), { "retry-after": "5" });
  expect(await waitFor(busy, inTime)).toEqual([["call", 1, 503, "ServerError"]]);
  expect(await waitFor(() => {}, inTime)).toEqual([["call", 1, undefined, "APITimeoutError"]]);
  // A timer can ring a bit early, and even then nothing is asked once more.
  let asked = 0;
  const count: Answer = (...given) => {
    asked++;
    return busy(...given);
  };
  await waitFor(count, (client) =>
    Promise.all(
      Array.from({ length: 200 }, (_, i) => client.wait(job("running") as never, { maxWait: 300 + i + i / 200 })),
    ),
  );
  expect(asked).toBeLessThanOrEqual(200); // on a slow machine the time of some is over before they ask
  // It ends once, also when it fails.
  const gone: Answer = (_, response) => json(response, 404, failure("not_found"));
  expect(await waitFor(gone, (client) => client.wait("job_1"))).toEqual([["call", 1, 404, "NotFoundError"]]);
  const itself: Record<string, unknown> = {};
  itself.pages = itself;
  expect(await waitFor(gone, (client) => client.request("POST", "/v1/jobs", { json: itself }))).toEqual([]);
  // Stopped in the pause: the try that was to come is none.
  const stopped = await waitFor(busy, (client) => {
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 100);
    return client.account.get({ signal: stop.signal });
  });
  expect(stopped.map(([type, attempts]) => [type, attempts])).toEqual([
    ["retry", undefined],
    ["call", 1],
  ]);
});

it("a loop through all pages is one piece of work", async () => {
  const { novitora, events } = await setup(({ path }, response) =>
    json(response, 200, { data: [{ id: "job_1" }], next_cursor: path.includes("cursor") ? null : "more" }),
  );
  for await (const one of novitora.jobs.list()) expect(one.id).toBe("job_1");
  expect(events).toHaveLength(2);
  expect(events[0]?.run).toBe(events[1]?.run);
});

it("a stream that fails without a word is fetched on, also when somebody listens", async () => {
  let asked = 0;
  const mark = { etag: '"1"' };
  const fetch = async () => {
    if (++asked > 1) return new Response("rest", { status: 206, headers: { ...mark, "content-range": "bytes 4-7/8" } });
    let isSent = false;
    const body = new ReadableStream({
      pull: (it) => {
        if (isSent) return it.error();
        isSent = true;
        it.enqueue(new TextEncoder().encode("some"));
      },
    });
    return new Response(body, { headers: { ...mark, "content-length": "8" } });
  };
  const { novitora, events } = await setup(() => {}, { fetch });
  expect(await (await novitora.download({ id: "file_1", url: "https://files.test/a" } as never)).text()).toBe(
    "somerest",
  );
  expect(events.map(({ type }) => type)).toEqual(["progress", "retry", "progress", "call"]);
});

it("what is no function is refused at once", () => {
  for (const onEvent of ["debug", false, null])
    expect(() => new Novitora({ apiKey: null, onEvent: onEvent as never })).toThrow("onEvent is a function");
});

it("nothing is told of a run that is over", async () => {
  const told: unknown[] = [];
  const work = openEvents((event) => told.push("state" in event ? event.state : event.type))?.();
  await work?.run("convert", async () => ({ id: "job_1", status: "succeeded" }));
  work?.progress("upload", 1, 2);
  expect(told).toEqual(["started", "succeeded"]);
});

it("every way to end is told", async () => {
  const { novitora, events } = await setup(({ path }, response) =>
    path.startsWith("/v1/batches") ? json(response, 200, batch("finished")) : json(response, 200, job("running")),
  );
  const states = () => events.splice(0).map((event) => ("state" in event ? event.state : event.type));
  const input = { file: "https://example.com/a", to: "pdf" };
  await novitora.run("convert", input, { maxWait: 0 });
  expect(states()).toEqual(["started", "call", "job", "unfinished"]);
  await novitora.batches.run("convert", { files: [input.file], to: "pdf" });
  const last = events.at(-1);
  expect(last).toMatchObject({ type: "run", state: "finished", batch_id: "batch_1" });
  expect(states()).toEqual(["started", "call", "job", "finished"]);
  const stop = new AbortController();
  const stopped = novitora.run("convert", input, { signal: stop.signal, onUpdate: () => stop.abort() });
  await expect(stopped).rejects.toThrow("Stopped");
  expect(states()).toEqual(["started", "call", "job", "stopped"]);
  const canceled = await setup((_, response) => json(response, 200, job("canceled")));
  await expect(canceled.novitora.run("convert", input)).rejects.toThrow();
  expect(canceled.events.at(-1)).toMatchObject({ type: "run", state: "canceled" });
  // Without a `run()` the requests of one method still have one number, and another method has another one.
  await novitora.start("convert", input);
  await novitora.jobs.get("job_1");
  expect(events.map(({ type }) => type)).toEqual(["call", "job", "call"]);
  expect(events[1]?.run).toBe(events[0]?.run);
  expect(events[2]?.run).not.toBe(events[0]?.run);
});

it("OpenTelemetry gets one tree for a run, with the names for HTTP", async () => {
  const exporter = new InMemorySpanExporter();
  const tracerProvider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  try {
    const { novitora } = await setup(story(), { onEvent: openTelemetry({ tracerProvider }) });
    const outer = tracerProvider.getTracer("a program").startSpan("order");
    await context.with(trace.setSpan(context.active(), outer) as Context, () => tellIt(novitora));
    outer.end();
    const spans = exporter.getFinishedSpans();
    const tree = (id: string | undefined, depth = 0): string[] =>
      spans
        .filter((span) => span.parentSpanContext?.spanId === id)
        .sort((a, b) => a.startTime[0] - b.startTime[0] || a.startTime[1] - b.startTime[1])
        .flatMap((span) => [`${"  ".repeat(depth)}${span.name}`, ...tree(span.spanContext().spanId, depth + 1)]);
    const lines = tree(undefined);
    expect(lines.slice(0, 2)).toEqual(["order", "  novitora convert"]);
    expect(lines).toHaveLength(spans.length);
    const start = lines.indexOf("    novitora POST /v1/tools/convert");
    expect(lines.slice(start, start + 4)).toEqual([
      "    novitora POST /v1/tools/convert",
      "      POST /v1/tools/convert",
      "      POST /v1/tools/convert",
      "    novitora GET /v1/jobs/{id}",
    ]);
    expect(lines.filter((line) => /^ {4}\S.*\{upload\}/.test(line))).toHaveLength(2);
    const [lost, again] = spans.filter(({ name }) => name === "POST /v1/tools/convert");
    expect(lost).toMatchObject({ kind: SpanKind.CLIENT, status: { code: SpanStatusCode.ERROR } });
    expect(lost?.attributes).toEqual({
      "http.request.method": "POST",
      "url.template": "/v1/tools/convert",
      "server.address": "127.0.0.1",
      "server.port": expect.any(Number),
      "error.type": "connection_lost",
    });
    expect(again?.attributes).toMatchObject({ "http.request.resend_count": 1, "http.response.status_code": 201 });
    const told = JSON.stringify(
      spans.map(({ name, attributes, status, events }) => [name, attributes, status, events]),
    );
    expect(told).not.toMatch(SECRETS);
  } finally {
    context.disable();
  }
});
