// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  APIConnectionError,
  APIError,
  type Batch,
  fromPath,
  hasEnded,
  Novitora,
  RateLimitError,
  save,
} from "../src/node.js";
import { type Answer, batch, etagOf, failure, json, type Seen, serve } from "./server.js";

let folder: string;
let close: (() => Promise<void>) | undefined;
beforeEach(async () => {
  // Only the pauses between two tries get shorter, not the limits of the requests.
  const real = globalThis.setTimeout;
  vi.stubGlobal("setTimeout", ((run: () => void, ms = 0) =>
    real(run, ms > 500 && ms < 20_000 && ms !== 10_000 ? ms / 100 : ms)) as typeof setTimeout);
  folder = await mkdtemp(join(tmpdir(), "novitora-test-"));
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await close?.();
  close = undefined;
  await rm(folder, { recursive: true, force: true });
});
const setup = async (answer: Answer) => {
  const server = await serve(answer);
  close = server.close;
  return { ...server, novitora: new Novitora({ apiKey: "nvt_live_eu_x", baseURL: server.url }) };
};
const isStart = (request: Seen) => request.path.startsWith("/v1/batches/") && request.method === "POST";
/** A file's text, so that its id says which one it was. */
const textOf = (request: Seen) => /\r\n\r\n(.*?)\r\n--/s.exec(request.body.toString())?.[1];
/** Takes every file, and starts every batch. */
const takes: Answer = (request, response) =>
  isStart(request)
    ? json(response, 201, batch("queued"))
    : request.path === "/v1/files"
      ? json(response, 201, { id: `file_${textOf(request)}` })
      : json(response, 200, batch("finished"));

it("files of this machine are sent first, each once, and a second run sends the same", async () => {
  const { novitora, seen } = await setup(takes);
  await writeFile(join(folder, "a.pdf"), "a");
  const film = new File(["film"], "film.mov");
  const run = () =>
    novitora.batches.run(
      "convert",
      {
        files: [fromPath(join(folder, "a.pdf")), "https://example.com/b.pdf", film, { id: "job_9" }, film, new Blob()],
        to: "mp4",
      },
      { idempotencyKey: "archive-7" },
    );
  expect((await run()).status).toBe("finished");
  await run();
  const uploads = seen.filter((one) => one.path === "/v1/files");
  expect(uploads.map(textOf).sort()).toEqual(["a", "a", "film", "film"]);
  expect(new Set(uploads.map((one) => one.headers["idempotency-key"])).size).toBe(2);
  const starts = seen.filter(isStart);
  expect(starts.map((one) => [one.path, one.headers["idempotency-key"]])).toEqual([
    ["/v1/batches/convert", "archive-7"],
    ["/v1/batches/convert", "archive-7"],
  ]);
  // An empty file goes inside the call: the API refuses it on its own, and here only its own job fails.
  const empty = "data:application/octet-stream;base64,";
  const files = ["file_a", "https://example.com/b.pdf", "file_film", "job_9", "file_film", empty];
  for (const one of starts) expect(JSON.parse(String(one.body))).toEqual({ files, to: "mp4" });
});

it("each entry of `jobs` keeps its own options, and equal files of two entries have keys of their own", async () => {
  const { novitora, seen } = await setup(takes);
  const jobs = [
    { files: [new Blob(["a"]), "file_9"], file_name: "one" },
    { files: ["https://example.com/b.pdf", new Blob(["b"])] },
    { files: [new Blob(["a"])] },
  ];
  await novitora.batches.start("merge-pdf", { jobs, reference: "order-1" });
  expect(JSON.parse(String(seen.at(-1)?.body))).toEqual({
    jobs: [
      { files: ["file_a", "file_9"], file_name: "one" },
      { files: ["https://example.com/b.pdf", "file_b"] },
      { files: ["file_a"] },
    ],
    reference: "order-1",
  });
  const keys = seen.filter((one) => one.path === "/v1/files").map((one) => one.headers["idempotency-key"]);
  expect(new Set(keys).size).toBe(3);
});

it.each([
  ["a path", { files: ["file_1", "a.pdf"] }, "`files[1]` is a text, but neither a link nor an id"],
  [
    "a file that is not there",
    { files: [..."abcdefgh"].map((one) => new Blob([one]) as unknown).concat(fromPath("/none/b.pdf")) },
    "ENOENT",
  ],
  ["files in `jobs`", { jobs: [{ file: "file_1" }, new Blob(["a"])] }, "`jobs[1]` is not what one job takes"],
  ["a list of files as a job", { jobs: [[new Blob(["a"]), new Blob(["b"])]] }, "`jobs[0]` is not what one job takes"],
  ["a list instead of the fields", [new Blob(["a"])], "The second value is an object with `files`"],
  [
    "an answer that is no file",
    { files: [..."abcdefgh"].map((one) => new Blob([one]) as unknown).concat(new Response("", { status: 404 })) },
    "has the status 404",
  ],
  ["a wrong file in an entry", { jobs: [{ file: "file_1" }, { file: { name: "a" } }] }, "`jobs[1].file` is no file"],
  ["too many files", { files: Array.from({ length: 1001 }, () => new Blob(["a"])) }, "takes 1000 files or jobs"],
])("%s is an error before anything is sent", async (_, input, message) => {
  const { novitora, seen } = await setup(takes);
  await expect(novitora.batches.run("convert", input as object)).rejects.toThrow(message);
  expect(seen).toHaveLength(0);
});

it("a full minute is waited out, however often the API says so, but not a full day", async () => {
  let refused = 0;
  let pause = "1";
  const { novitora, seen } = await setup((request, response, count) => {
    // The sixth answer is a break, and still the first try: a rate limit is none.
    if (request.method === "POST" && refused++ < 6)
      return json(response, refused === 6 ? 502 : 429, failure("rate_limited", true), { "retry-after": pause });
    takes(request, response, count);
  });
  const files = [new Blob(["a"])];
  await novitora.batches.start("convert", { files, to: "pdf" });
  expect(seen).toHaveLength(8);
  refused = 5; // the start itself waits as well
  await novitora.batches.start("convert", { files: ["file_1"], to: "pdf" });
  refused = 0;
  await expect(novitora.start("convert", { file: "file_1", to: "pdf" })).rejects.toBeInstanceOf(RateLimitError);
  expect(refused).toBe(3);
  refused = 0;
  await expect(novitora.batches.start("convert", { files, to: "pdf" }, { retries: false })).rejects.toBeInstanceOf(
    RateLimitError,
  );
  expect(refused).toBe(1);
  refused = 0;
  pause = "3600";
  await expect(novitora.batches.start("convert", { files, to: "pdf" })).rejects.toMatchObject({ retryAfter: 3600 });
  expect(refused).toBe(1);

  // Five minutes at most, with the bit by chance: then the caller hears of it.
  refused = 0;
  pause = "299";
  const chance = vi.spyOn(Math, "random").mockReturnValue(0.5);
  await expect(novitora.batches.start("convert", { files, to: "pdf" })).rejects.toBeInstanceOf(RateLimitError);
  chance.mockRestore();
  expect(refused).toBe(1);
  refused = 0;
  pause = "1";
  const clock = performance.now.bind(performance);
  const later = vi.spyOn(performance, "now").mockImplementation(() => clock() + refused * 301_000);
  await expect(novitora.batches.start("convert", { files, to: "pdf" })).rejects.toBeInstanceOf(RateLimitError);
  later.mockRestore();
  expect(refused).toBe(1);
});

it("every call of a batch waits longer than a minute when the API says so, also each of a big file", async () => {
  const shortened = globalThis.setTimeout;
  vi.stubGlobal("setTimeout", ((run: () => void, ms = 0) =>
    shortened(run, ms >= 90_000 && ms < 100_000 ? 1 : ms)) as typeof setTimeout);
  const refused = new Map<string, number>();
  const { novitora, url } = await setup((request, response, count) => {
    const call = `${request.method} ${request.path}`;
    refused.set(call, (refused.get(call) ?? 0) + 1);
    if ((refused.get(call) as number) <= 3)
      return json(response, 429, failure("rate_limited", true), { "retry-after": "90" });
    if (request.method === "PUT") return response.writeHead(200).end();
    if (request.path !== "/v1/files/start-upload") return takes(request, response, count);
    const parts = [{ number: 1, offset: 0, size: 5, url: `${url}/part`, received: false }];
    return json(response, 200, { id: "file_big", upload: { method: "PUT", headers: {}, parts, expires_at: "" } });
  });
  await novitora.batches.start("convert", { files: [new Blob([Buffer.alloc(21 * 1024 * 1024)])], to: "pdf" });
  expect(Object.fromEntries(refused)).toEqual({
    "POST /v1/files/start-upload": 4,
    "PUT /part": 4,
    "GET /v1/files/file_big": 4,
    "POST /v1/batches/convert": 4,
  });
});

it("a batch waits no hour for something that is broken", async () => {
  const { novitora, seen } = await setup((_, response) => response.writeHead(502, { "retry-after": "3600" }).end());
  await expect(novitora.batches.start("convert", { files: ["file_1"], to: "pdf" })).rejects.toBeInstanceOf(APIError);
  expect(seen).toHaveLength(1);
});

it("a file that the API refuses is named, stops the others and starts nothing", async () => {
  const { novitora, seen } = await setup((request, response, count) => {
    if (textOf(request) !== "bad") return takes(request, response, count);
    json(response, 413, failure("file_too_large"));
  });
  const jobs = Array.from({ length: 200 }, (_, i) => ({ file: new File([i === 3 ? "bad" : "good"], `${i}.pdf`) }));
  const error = await novitora.batches.run("compress-pdf", { jobs }).catch((e) => e);
  expect(error).toMatchObject({ code: "file_too_large", param: "jobs[3].file" });
  expect(error.message).toBe("jobs[3].file (3.pdf): about file_too_large");
  expect(error.idempotencyKey).toMatch(/^sdk-/);
  expect(seen.length).toBeLessThan(20);
  expect(seen.some(isStart)).toBe(false);
});

it("failed files and a canceled batch are no errors, and the caller hears how far it is", async () => {
  const counts = { total: 3, queued: 0, running: 0, succeeded: 0, failed: 3, canceled: 0 };
  const states = [batch("queued"), batch("running"), batch("a-state-of-2028"), batch("finished", { counts })];
  const { novitora, seen } = await setup((request, response) =>
    json(response, isStart(request) ? 201 : 200, states.shift() ?? batch("canceled")),
  );
  const heard: string[] = [];
  const done = await novitora.batches.run(
    "convert",
    { files: ["file_1"], to: "pdf" },
    { onUpdate: ({ status }) => heard.push(status) },
  );
  expect(done.counts.failed).toBe(3);
  expect(heard).toEqual(["queued", "running", "a-state-of-2028", "finished"]);
  expect(seen.slice(1).map((one) => one.path)).toEqual(Array(3).fill("/v1/batches/batch_1?wait=25"));
  expect((await novitora.batches.wait("batch_1")).status).toBe("canceled");
  expect([hasEnded(done), hasEnded(batch("canceled")), hasEnded(batch("running"))]).toEqual([true, true, false]);
  await novitora.batches.wait(done);
  expect(seen).toHaveLength(5); // it had ended, so nobody was asked
});

it("waits on in a state that only the other kind ends in", async () => {
  const ends = { jobs: ["finished", "succeeded"], batches: ["succeeded", "failed", "finished"] };
  const { novitora, seen } = await setup((request, response) => {
    const kind = request.path.startsWith("/v1/jobs/") ? "jobs" : "batches";
    const status = ends[kind].shift() as string;
    json(response, 200, kind === "jobs" ? { id: "job_1", status } : batch(status));
  });
  expect((await novitora.wait("job_1")).status).toBe("succeeded");
  expect((await novitora.batches.wait("batch_1")).status).toBe("finished");
  expect(seen).toHaveLength(5);
  // What has no id of ours has ended in any of them.
  const others = [
    { status: "finished" },
    { status: "succeeded" },
    { id: 1, status: "succeeded" },
    { id: null, status: "finished" },
  ];
  expect(others.map(hasEnded)).toEqual([true, true, true, true]);
});

it("the unfinished batch comes back when the caller's time is over", async () => {
  const { novitora } = await setup((_, response) => json(response, 201, batch("running")));
  const open = await novitora.batches.run("convert", { files: ["file_1"], to: "pdf" }, { maxWait: 0 });
  expect(open.status).toBe("running");
});

it.each(["run", "start"] as const)(
  "an error leads on: by the key when %s() was cut, by the batch when it had begun",
  async (how) => {
    let isGone = true;
    const { novitora, seen } = await setup((request, response, count) => {
      if (isGone && isStart(request)) return response.destroy();
      if (request.method === "GET") return json(response, 404, failure("not_found"));
      takes(request, response, count);
    });
    const input = { files: [new Blob(["a"])], to: "pdf" };
    const { batches } = novitora;
    const begun = how === "run" ? batches.run("convert", input) : batches.start("convert", input);
    const cut = await begun.catch((error) => error);
    expect(cut).toBeInstanceOf(APIConnectionError);
    expect(cut.batch).toBeUndefined();
    expect(seen.filter(isStart)).toHaveLength(3);
    isGone = false;
    await novitora.batches.start("convert", input, { idempotencyKey: cut.idempotencyKey });
    for (const which of [isStart, (one: Seen) => one.path === "/v1/files"])
      expect(new Set(seen.filter(which).map((one) => one.headers["idempotency-key"])).size).toBe(1);
    const later = await novitora.batches.run("convert", input).catch((error) => error);
    expect((later.batch as Batch).id).toBe("batch_1");
  },
);

it("the ZIP of a batch goes on where it broke off, by its link or with the key", async () => {
  const end = Buffer.alloc(22);
  end.write("PK\x05\x06", "latin1");
  end.writeUInt32LE(300_000, 16);
  const content = Buffer.concat([Buffer.from(Array.from({ length: 300_000 }, (_, i) => i % 251)), end]);
  const { novitora, seen, url } = await setup((request, response) => {
    if (request.path === "/v1/batches/batch_1") return json(response, 200, batch("finished"));
    const from = Number(request.headers.range?.match(/^bytes=(\d+)-$/)?.[1] ?? 0);
    const rest = content.subarray(from);
    response.writeHead(from > 0 ? 206 : 200, {
      "content-type": "application/zip",
      "content-disposition": 'attachment; filename="convert-3.zip"',
      "content-length": rest.length,
      etag: etagOf(content),
      ...(from > 0 && { "content-range": `bytes ${from}-${content.length - 1}/${content.length}` }),
    });
    if (rest.length <= 100_000) return response.end(rest);
    response.write(rest.subarray(0, 100_000), () => setTimeout(() => response.destroy(), 20));
  });
  const linked = batch("finished", { download_url: `${url}/d/convert-3.zip` }) as unknown as Batch;
  for (const source of [linked, "batch_1"]) {
    seen.length = 0;
    const path = await save(novitora.download(source), `${folder}/`);
    expect(path).toBe(join(folder, "convert-3.zip"));
    expect((await readFile(path)).equals(content)).toBe(true);
    const parts = seen.filter((one) => one.path !== "/v1/batches/batch_1");
    expect(parts.length).toBeGreaterThan(1);
    const [place, key] = source === linked ? ["/d/convert-3.zip", undefined] : [CONTENT, "Bearer nvt_live_eu_x"];
    for (const one of parts) expect([one.path, one.headers.authorization]).toEqual([place, key]);
  }
  await expect(save(novitora.download(linked), join(folder, "all.pdf"))).rejects.toThrow("comes as a ZIP");
});
const CONTENT = "/v1/batches/batch_1/content";
