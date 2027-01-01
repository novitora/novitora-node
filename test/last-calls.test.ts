// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AbortError, APITimeoutError, fromStream, Novitora, save } from "../src/node.js";
import { type Answer, failure, job, json, serve } from "./server.js";

const KEY = "nvt_live_eu_secret";
const LAST = "novitora-last-call";
const ATTEMPT = "novitora-attempt";
/** Everything that one told call may be made of. */
const SHAPE =
  /^(start|upload|wait|download|other);end=(ok|refused|late|broken|damaged|stopped);ms=\d{1,9}(;id=req_[A-Za-z0-9]{1,60})?$/;
const closing: (() => Promise<void>)[] = [];
const serveIt = async (answer: Answer) => {
  const server = await serve(answer);
  closing.push(server.close);
  return server;
};
const setup = async (answer: Answer, options = {}) => {
  const server = await serveIt(answer);
  const told = () => server.seen.map(({ headers }) => String(headers[LAST] ?? "").replace(/ms=\d+/g, "ms=_"));
  return { ...server, told, novitora: new Novitora({ apiKey: KEY, baseURL: server.url, ...options }) };
};
const account = (response: Parameters<Answer>[1]) => json(response, 200, {}, { "request-id": "req_account" });

beforeEach(() => {
  vi.stubEnv("NOVITORA_BASE_URL", undefined);
  const real = globalThis.setTimeout;
  // The pauses between tries.
  vi.stubGlobal("setTimeout", ((run: () => void, ms = 0) =>
    real(run, ms > 500 && ms < 20_000 ? ms / 100 : ms)) as typeof setTimeout);
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await Promise.all(closing.splice(0).map((close) => close()));
});

describe("a request says how the calls before it ended", () => {
  it("tells a start that ran out of time and a download that broke off, each once", async () => {
    const files = await serveIt((_request, response) => {
      response.writeHead(200, { "content-length": "100", etag: '"a"' });
      response.write("half of it");
      setTimeout(() => response.destroy(), 5);
    });
    const { novitora, told } = await setup(async (request, response) => {
      if (request.method === "GET") return account(response);
      await new Promise((resolve) => response.on("close", resolve));
    });
    const file = "https://example.com/secret-name.pdf?token=secret";
    // Long enough for a slow machine: the request has to get there before its time is over.
    await expect(novitora.start("convert", { file, to: "pdf" }, { timeout: 450, retries: false })).rejects.toThrow();
    const link = `${files.url}/secret-name.pdf?token=secret`;
    const done = job("succeeded", { download_url: link, output_count: 1 });
    await expect((await novitora.download(done as never, { retries: false })).bytes()).rejects.toThrow();
    await novitora.account.get();
    await novitora.account.get();
    expect(told()).toEqual(["", "start;end=late;ms=_, download;end=broken;ms=_", ""]);
    // No other address hears of it.
    for (const { headers } of files.seen)
      expect(Object.keys(headers).filter((name) => /novitora/.test(name))).toEqual([]);
  });

  it("holds words, numbers and our own request ids, and nothing of the customer's", async () => {
    const storage = await serveIt((_request, response) => response.writeHead(200).end());
    const { novitora, seen } = await setup((request, response) => {
      if (request.path === "/v1/files/start-upload" || request.path === "/v1/files/file_1") {
        const parts = [{ url: `${storage.url}/secret-part?sig=secret`, offset: 0, size: 30_000_000, received: false }];
        const upload = request.method === "POST" ? { parts, headers: {} } : null;
        return json(response, 200, { id: "file_1", status: "ready", upload }, { "request-id": "req_file" });
      }
      if (request.path.startsWith("/v1/tools/"))
        return json(response, 201, job("queued"), {
          "request-id": request.path.endsWith("/protect-pdf") ? "secret id" : "req_start",
        });
      if (request.path.startsWith("/v1/jobs/")) return json(response, 200, job("succeeded"));
      if (request.path === "/v1/batches/convert") return json(response, 422, failure("secret_code"));
      return account(response);
    });
    const file = new File([new Uint8Array(30_000_000)], "secret-name.pdf");
    await novitora.run("convert", { file, to: "pdf", password: "secret" } as never, { idempotencyKey: "secret-key" });
    await expect(
      novitora.batches.start("convert", { files: ["https://example.com/secret"], to: "pdf" }),
    ).rejects.toThrow();
    await novitora.start("protect-pdf", { file: "file_1", password: "secret" });
    await novitora.account.get();
    const all = seen.flatMap(({ headers }) => String(headers[LAST] ?? "").split(", ")).filter(Boolean);
    expect(all.map((one) => one.replace(/ms=\d+/, "ms=_"))).toEqual([
      "upload;end=ok;ms=_",
      "start;end=ok;ms=_;id=req_start",
      "wait;end=ok;ms=_",
      "start;end=refused;ms=_;id=req_1",
      "start;end=ok;ms=_",
    ]);
    for (const one of all) expect(one).toMatch(SHAPE);
    expect(storage.seen).toHaveLength(1);
    expect(Object.keys(storage.seen[0]?.headers ?? {}).filter((name) => /novitora/.test(name))).toEqual([]);
  });

  it("tells a stream of many parts as one upload", async () => {
    const storage = await serveIt((_request, response) => response.writeHead(200).end());
    const size = 20 * 1024 * 1024 + 1;
    const { novitora, seen, told } = await setup((request, response) => {
      if (request.path === "/v1/account") return account(response);
      const parts = [0, 1, 2].map((n) => {
        const offset = n * 8 * 1024 * 1024;
        return { number: n + 1, url: storage.url, offset, size: Math.min(8 * 1024 * 1024, size - offset) };
      });
      const upload = request.method === "POST" ? { parts, headers: {} } : null;
      return json(response, 200, { id: "file_1", status: "ready", upload });
    });
    await novitora.files.upload(fromStream(new Blob([new Uint8Array(size)]).stream(), { name: "a.mov", size }));
    await novitora.account.get();
    expect(storage.seen).toHaveLength(3);
    expect(seen).toHaveLength(3);
    expect(told().filter(Boolean)).toEqual(["upload;end=ok;ms=_"]);
  });

  it("tells a call whose `maxTotal` was over as late, and one that the caller stopped as stopped", async () => {
    const folder = await mkdtemp(join(tmpdir(), "novitora-"));
    const files = await serveIt((request, response) => {
      if (request.path === "/begins") response.writeHead(200).write("the beginning");
    });
    const { novitora, told } = await setup((request, response) => {
      if (request.path === "/v1/account") return account(response);
      if (request.path.startsWith("/v1/jobs/")) return; // no answer
      if (request.path === "/v1/tools/convert") return;
      json(response, 404, failure("not_found"));
    });
    const file = { id: "file_1", name: "a.pdf", size: 50, url: `${files.url}/begins` };
    const silent = { ...file, url: `${files.url}/silent` };
    const time = { maxTotal: 150 };
    const late = [
      () => novitora.start("convert", { file: "file_1", to: "pdf" }, time),
      () => novitora.wait("job_1", time),
      () => novitora.download(file as never, time).then((one) => one.bytes()),
      () => save(novitora.download(file as never), `${folder}/`, time),
      () => save(novitora.download(silent as never), `${folder}/`, time),
    ];
    for (const call of late) await expect(call()).rejects.toBeInstanceOf(APITimeoutError);
    await novitora.account.get();
    const stop = () => ({ signal: AbortSignal.timeout(150) });
    await expect(novitora.wait("job_1", { ...stop(), maxTotal: 60_000 })).rejects.toBeInstanceOf(AbortError);
    await expect(save(novitora.download(file as never), `${folder}/`, stop())).rejects.toBeInstanceOf(AbortError);
    await novitora.account.get();
    expect(told().join(", ").split(", ").filter(Boolean)).toEqual([
      "start;end=late;ms=_",
      "wait;end=late;ms=_",
      ...Array(3).fill("download;end=late;ms=_"),
      "wait;end=stopped;ms=_",
      "download;end=stopped;ms=_",
    ]);
    await rm(folder, { recursive: true });
  });

  it("tells a result that came damaged, and a download that its reader stopped", async () => {
    const files = await serveIt((_request, response) => response.end("not as long as promised"));
    const { novitora, told } = await setup((_request, response) => account(response));
    const file = { id: "file_1", name: "a.pdf", size: 5, url: files.url };
    await expect(novitora.download(file as never)).rejects.toThrow("This is not the result");
    const stopped = await novitora.download({ ...file, size: 23 } as never);
    await stopped.stream.cancel();
    await novitora.account.get();
    expect(told()).toEqual(["download;end=damaged;ms=_, download;end=stopped;ms=_"]);
  });

  it("keeps quiet about a slip in the caller's own code, and about other calls that were answered", async () => {
    const { novitora, told } = await setup((request, response) =>
      request.path === "/v1/tools" ? json(response, 404, failure("not_found")) : account(response),
    );
    await expect(novitora.run("convert", { file: {} } as never)).rejects.toThrow("is no file");
    await expect(novitora.download(job("succeeded") as never)).rejects.toThrow("made no file");
    await expect(novitora.request("GET", "/v1/tools")).rejects.toThrow();
    await novitora.account.get();
    await novitora.account.get();
    expect(told().join("")).toBe("");
  });

  it("tells again what a broken connection took with it", async () => {
    let isAway = true;
    const { novitora, told } = await setup((request, response) => {
      if (request.path !== "/v1/account") return json(response, 422, failure("unknown_option"));
      if (isAway) return response.destroy();
      return account(response);
    });
    await expect(novitora.start("convert", { file: "file_1", to: "pdf" })).rejects.toThrow();
    await expect(novitora.account.get({ retries: false })).rejects.toThrow();
    isAway = false;
    await novitora.account.get();
    expect(told().slice(1)).toEqual([
      "start;end=refused;ms=_;id=req_1",
      "start;end=refused;ms=_;id=req_1, other;end=broken;ms=_",
    ]);
  });

  it("tells five with one request, and keeps the last twenty", async () => {
    const files = await serveIt((_request, response) => response.end("12345"));
    const { novitora, told } = await setup((_request, response) => account(response));
    // None of these goes to the API, so they pile up. The first ones are damaged.
    for (let i = 0; i < 25; i++) {
      const file = { id: "file_1", name: "a.pdf", size: i < 5 ? 4 : 5, url: files.url };
      await novitora.download(file as never).then(
        (one) => one.bytes(),
        () => undefined,
      );
    }
    for (let i = 0; i < 5; i++) await novitora.account.get();
    const five = Array(5).fill("download;end=ok;ms=_").join(", ");
    expect(told()).toEqual([five, five, five, five, ""]);
  });

  it("does not with `telemetry: false`, and never from a web page", async () => {
    const answer: Answer = (request, response) =>
      request.path === "/v1/account" ? account(response) : json(response, 422, failure("unknown_option"));
    const quiet = await setup(answer, { telemetry: false });
    await expect(quiet.novitora.start("convert", { file: "file_1", to: "pdf" })).rejects.toThrow();
    await quiet.novitora.account.get();
    expect(quiet.told()).toEqual(["", ""]);

    vi.stubGlobal("window", {});
    vi.stubGlobal("document", {});
    const page = await setup(answer, { apiKey: "nvt_tmp_live_eu_x" });
    await expect(page.novitora.start("convert", { file: "file_1", to: "pdf" })).rejects.toThrow();
    await page.novitora.account.get();
    expect(page.told()).toEqual(["", ""]);
  });
});

describe("a request says which try it is", () => {
  const attempts = (seen: { headers: Record<string, unknown> }[]) => seen.map(({ headers }) => headers[ATTEMPT]);

  it("from the second one on, also without telemetry", async () => {
    const { novitora, seen } = await setup(
      (_request, response, count) =>
        count < 3 ? json(response, 503, failure("busy", true)) : json(response, 201, job("queued")),
      { telemetry: false },
    );
    await novitora.start("convert", { file: "file_1", to: "pdf" });
    await novitora.account.get();
    expect(attempts(seen)).toEqual([undefined, "2", "3", undefined]);
  });

  it("also for a download from the API that broke off before its first byte", async () => {
    const { novitora, seen } = await setup((_request, response, count) => {
      response.writeHead(200, { "content-length": "5" });
      if (count > 1) return response.end("12345");
      response.flushHeaders();
      setTimeout(() => response.destroy(), 5);
    });
    const file = { id: "file_1", name: "a.pdf", size: 5, url: null };
    expect(await (await novitora.download(file as never)).text()).toBe("12345");
    expect(attempts(seen)).toEqual([undefined, "2"]);
  });

  it("also while it waits for a job, where the repeats are counted elsewhere", async () => {
    const { novitora, seen } = await setup((_request, response, count) => {
      if (count === 2 || count === 3) return json(response, 502, "away");
      return json(response, 200, job(count < 5 ? "running" : "succeeded"));
    });
    await novitora.wait("job_1");
    expect(attempts(seen)).toEqual([undefined, undefined, "2", "3", undefined]);
  });
});
