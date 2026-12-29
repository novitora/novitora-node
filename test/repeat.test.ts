// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { inspect } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { quoted, retryAfterSeconds } from "../src/errors.js";
import {
  APIConnectionError,
  APIError,
  APITimeoutError,
  fromPath,
  JobFailedError,
  NotFoundError,
  Novitora,
  NovitoraError,
  RateLimitError,
  ServerError,
  VERSION,
  verifyWebhook,
} from "../src/node.js";
import { pauseBefore } from "../src/transport.js";
import { type Answer, failure, job, json, serve } from "./server.js";

const LINK = "https://novitora.com/samples/invoice.docx";
const INPUT = { file: LINK, to: "pdf" };
let close: (() => Promise<void>) | undefined;
const setup = async (answer: Answer, options = {}) => {
  const server = await serve(answer);
  close = server.close;
  return { ...server, novitora: new Novitora({ apiKey: "nvt_live_eu_x", baseURL: server.url, ...options }) };
};
// The pauses between tries are looked at on their own below; here they only have to be short. The 10 seconds of a read
// that does not wait stay, because a busy machine needs them.
beforeEach(() => {
  vi.stubEnv("NOVITORA_BASE_URL", undefined);
  const real = globalThis.setTimeout;
  vi.stubGlobal("setTimeout", ((run: () => void, ms = 0) =>
    real(run, ms === 10_000 || ms > 20_000 ? ms : ms / 100)) as typeof setTimeout);
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await close?.();
  close = undefined;
});

describe("a start is repeated with the same key", () => {
  it.each([
    ["the connection breaks before the answer", (r) => r.destroy()],
    [
      "the answer breaks off",
      (r) => {
        r.writeHead(201, { "content-type": "application/json", "content-length": "999" });
        r.write('{"id":');
        setTimeout(() => r.destroy(), 5);
      },
    ],
    [
      "a proxy answers 502 with a web page",
      (r) => {
        r.writeHead(502, { "content-type": "text/html" });
        r.end("<html>");
      },
    ],
    ["503 with Retry-After", (r) => json(r, 503, failure("temporarily_unavailable", true), { "retry-after": "1" })],
  ] as [string, (response: Parameters<Answer>[1]) => void][])("%s", async (_, breakIt) => {
    const { novitora, seen } = await setup((_request, response, count) =>
      count < 3 ? breakIt(response) : json(response, 201, job("succeeded")),
    );
    expect((await novitora.run("convert", INPUT)).status).toBe("succeeded");
    expect(seen).toHaveLength(3);
    expect(new Set(seen.map((one) => one.headers["idempotency-key"])).size).toBe(1);
    expect(seen[0]?.headers["idempotency-key"]).toMatch(/^sdk-/);
  });

  it("never more than three times in all", async () => {
    const { novitora, seen } = await setup((_, response) => response.destroy());
    await expect(novitora.start("convert", INPUT)).rejects.toBeInstanceOf(APIConnectionError);
    expect(seen).toHaveLength(3);
  });

  it("not at all when repeats are switched off", async () => {
    const { novitora, seen } = await setup((_, response) => json(response, 500, failure("internal_error", true)), {
      retries: false,
    });
    await expect(novitora.start("convert", INPUT)).rejects.toMatchObject({ status: 500, code: "internal_error" });
    expect(seen).toHaveLength(1);
  });

  it("two calls have two keys, and the caller's own key is sent as it is", async () => {
    const { novitora, seen } = await setup((_, response) => json(response, 201, job("succeeded")));
    await novitora.start("convert", INPUT);
    await novitora.start("convert", INPUT);
    await novitora.start("convert", INPUT, { idempotencyKey: "order-7" });
    const keys = seen.map((one) => one.headers["idempotency-key"]);
    expect(new Set(keys).size).toBe(3);
    expect(keys[2]).toBe("order-7");
  });

  it.each([408, 425, 500, 502, 504, 520, 524, 529, 530])("after a %i", async (status) => {
    const { novitora, seen } = await setup((_, response, count) =>
      count === 1 ? response.writeHead(status).end() : json(response, 201, job("succeeded")),
    );
    expect((await novitora.start("convert", INPUT)).status).toBe("succeeded");
    expect(seen).toHaveLength(2);
  });

  it.each([
    ["a broken connection", APIConnectionError, (r) => r.destroy()],
    ["a 502", ServerError, (r) => r.writeHead(502).end()],
  ] as [string, typeof NovitoraError, (response: Parameters<Answer>[1]) => void][])(
    "and when all tries ended in %s, the error brings the key, so the caller can go on without paying twice",
    async (_, kind, breakIt) => {
      const { novitora, seen } = await setup((_request, response) => breakIt(response));
      const error = await novitora.run("convert", INPUT).catch((e) => e);
      expect(error).toBeInstanceOf(kind);
      expect(error.idempotencyKey).toMatch(/^sdk-/);
      expect(error.idempotencyKey).toBe(seen[0]?.headers["idempotency-key"]);
      // The key of the work, also when it broke at one of its uploads, which have keys of their own.
      const input = { files: [LINK, new Blob(["pdf"])] };
      const other = await novitora.run("merge-pdf", input, { idempotencyKey: "order-7" }).catch((e) => e);
      expect(other).toBeInstanceOf(kind);
      expect(other.idempotencyKey).toBe("order-7");
    },
  );

  it("an empty key is refused before anything is sent", async () => {
    const { novitora, seen } = await setup((_, response) => json(response, 201, job("succeeded")));
    const empty = { idempotencyKey: "" };
    const files = ["https://example.com/a.pdf", new Blob(["b"])]; // the second one would be sent first
    await expect(novitora.start("merge-pdf", { files }, empty)).rejects.toThrow("idempotencyKey");
    await expect(novitora.files.upload(new Blob(["b"]), empty)).rejects.toThrow("idempotencyKey");
    expect(seen).toHaveLength(0);
  });
});

it("a pause longer than a minute goes to the caller", async () => {
  const { novitora, seen } = await setup((_, response) =>
    json(response, 429, failure("daily_limit", true), { "retry-after": "3600" }),
  );
  const error = await novitora.start("convert", INPUT).catch((e) => e);
  expect(error).toBeInstanceOf(RateLimitError);
  expect(error.retryAfter).toBe(3600);
  expect(seen).toHaveLength(1);
});

it("the pauses are about 1 and 4 seconds, and never shorter than the API asked", () => {
  for (let i = 0; i < 200; i++) {
    expect(pauseBefore(1)).toBeGreaterThanOrEqual(750);
    expect(pauseBefore(1)).toBeLessThanOrEqual(1250);
    expect(pauseBefore(2)).toBeGreaterThanOrEqual(3000);
    expect(pauseBefore(2)).toBeLessThanOrEqual(5000);
    expect(pauseBefore(1, new Headers({ "retry-after": "7" }))).toBeGreaterThanOrEqual(7000);
    expect(pauseBefore(1, new Headers({ "retry-after": "0" }))).toBeGreaterThanOrEqual(1000);
  }
});

it("a time to come back is read by the clock of the server, because the one here can be wrong", () => {
  const until = (time: string, date?: string) =>
    retryAfterSeconds(new Headers({ "retry-after": time, ...(date && { date }) }));
  expect(until("Fri, 01 Jan 2027 00:00:30 GMT", "Fri, 01 Jan 2027 00:00:00 GMT")).toBe(30);
  expect(until("Fri, 01 Jan 2027 00:00:00 GMT", "Fri, 01 Jan 2027 00:00:30 GMT")).toBe(0);
  expect(until(new Date(Date.now() + 40_000).toUTCString())).toBeGreaterThan(30);
  expect(until("soon")).toBeUndefined();
});

it("what must not happen twice is repeated only when the API refused it", async () => {
  const { novitora, seen } = await setup((_, response, count) =>
    count === 1 ? json(response, 429, failure("too_many_requests", true), { "retry-after": "1" }) : response.destroy(),
  );
  await expect(novitora.webhooks.rotateSecret("wh_1", {})).rejects.toBeInstanceOf(APIConnectionError);
  expect(seen).toHaveLength(2);
});

it.each([
  [[503], false],
  [[429], false],
  [[500], true],
  [[500, 503], true],
] as const)("a delete that got %j and then finds nothing: done is %s", async (before, isDone) => {
  const { novitora } = await setup((_, response, count) =>
    json(response, before[count - 1] ?? 404, failure(before[count - 1] ? "busy" : "not_found")),
  );
  const done = await novitora.jobs.delete("job_1").then(
    () => true,
    (error) => error,
  );
  if (isDone) expect(done).toBe(true);
  else expect(done).toBeInstanceOf(NotFoundError);
});

it("a repeated delete that finds nothing is done, a first one is an error", async () => {
  const { novitora } = await setup((_, response, count) =>
    count === 1 ? response.destroy() : json(response, 404, failure("not_found")),
  );
  await expect(novitora.jobs.delete("job_1")).resolves.toBeUndefined();
  await expect(novitora.jobs.delete("job_1")).rejects.toBeInstanceOf(APIError);
});

describe("waiting", () => {
  it("goes on until the job ends, also through a state it does not know", async () => {
    const states = ["queued", "paused_for_review", "running", "succeeded"];
    const { novitora, seen } = await setup((request, response, count) =>
      json(response, request.method === "POST" ? 201 : 200, job(states[count - 1] as string)),
    );
    const updates: string[] = [];
    const done = await novitora.run("convert", INPUT, { onUpdate: (one) => updates.push(one.status) });
    expect(done.status).toBe("succeeded");
    expect(updates).toEqual(states);
    expect(seen[0]?.path).toBe("/v1/tools/convert?wait=25");
    expect(seen[1]?.path).toBe("/v1/jobs/job_1?wait=25");
  });

  it.each(["failed", "canceled"])("throws when the job is %s, with the job on the error", async (status) => {
    const reason = status === "failed" ? failure("password_required").error : null;
    const { novitora } = await setup((_, response) => json(response, 201, job(status, { error: reason })));
    const error = await novitora.run("convert", INPUT).catch((e) => e);
    expect(error).toBeInstanceOf(JobFailedError);
    expect(error.job.id).toBe("job_1");
    expect(error.code).toBe(status === "failed" ? "password_required" : "job_canceled");
  });

  it("gives the unfinished job when the caller's time is over", async () => {
    const { novitora } = await setup((_, response) => json(response, 200, job("running")));
    expect((await novitora.run("convert", INPUT, { maxWait: 0 })).status).toBe("running");
  });

  it("a start that the API holds gets that time on top of its own limit", async () => {
    const { novitora, seen } = await setup((_, response) =>
      setTimeout(() => json(response, 201, job("succeeded")), 2_000),
    );
    // The clock runs a hundred times faster here, so 4 ms are too short for an answer that takes 20.
    expect((await novitora.run("convert", INPUT, { timeout: 400 })).status).toBe("succeeded");
    expect(seen).toHaveLength(1);
  });

  it("reads on through a longer break, because the job goes on too", async () => {
    const { novitora, seen } = await setup((request, response, count) => {
      if (request.method === "POST") return json(response, 201, job("queued"));
      if (count < 5) return json(response, 503, failure("temporarily_unavailable", true));
      return count < 6 ? response.destroy() : json(response, 200, job("succeeded"));
    });
    expect((await novitora.run("convert", INPUT)).status).toBe("succeeded");
    expect(seen).toHaveLength(6);
  });

  it("ends when nothing answered for five minutes, and the error carries the job, so nobody loses it", async () => {
    let gone = 0;
    const now = performance.now.bind(performance);
    vi.spyOn(performance, "now").mockImplementation(() => now() + gone);
    const { novitora, seen } = await setup((request, response) => {
      if (request.method === "POST") return json(response, 201, job("queued"));
      gone += 65_000; // so that a slow machine has seconds to spare
      return response.destroy();
    });
    const error = await novitora.run("convert", INPUT).catch((e) => e);
    vi.restoreAllMocks();
    expect(error).toBeInstanceOf(APIConnectionError);
    expect(error.job.id).toBe("job_1");
    expect(seen).toHaveLength(6);
  });

  it("ends at once when the API says that asking again is of no use", async () => {
    const { novitora, seen } = await setup((request, response) =>
      request.method === "POST" ? json(response, 201, job("queued")) : json(response, 404, failure("not_found")),
    );
    await expect(novitora.run("convert", INPUT)).rejects.toBeInstanceOf(NotFoundError);
    expect(seen).toHaveLength(2);
  });

  it("asks without waiting once something on the way broke off a waiting answer", async () => {
    const { novitora, seen } = await setup((request, response, count) => {
      if (request.method === "POST") return json(response, 201, job("queued"));
      return request.path.includes("wait=")
        ? response.destroy()
        : json(response, 200, job(count < 5 ? "running" : "succeeded"), { "retry-after": "2" });
    });
    expect((await novitora.run("convert", INPUT)).status).toBe("succeeded");
    expect(seen.slice(1).map((one) => one.path)).toEqual([
      "/v1/jobs/job_1?wait=25",
      ...Array.from({ length: 3 }, () => "/v1/jobs/job_1"),
    ]);
  });

  it("keeps the caller's time when somebody sets the clock of the system", async () => {
    const now = Date.now;
    const { novitora } = await setup((_, response, count) => {
      vi.spyOn(Date, "now").mockImplementation(() => now() + count * 3_600_000);
      json(response, 200, job(count < 3 ? "running" : "succeeded"));
    });
    const done = await novitora.run("convert", INPUT, { maxWait: 60_000 });
    vi.restoreAllMocks();
    expect(done.status).toBe("succeeded");
  });

  it("never outlasts the caller's time, also when a read hangs", async () => {
    vi.unstubAllGlobals(); // with the real clock
    const { novitora } = await setup((request, response) => {
      if (request.method === "POST") json(response, 201, job("running"));
    });
    const before = Date.now();
    const runs = [true, false].map((retries) => novitora.run("convert", INPUT, { maxWait: 1200, retries }));
    expect((await Promise.all(runs)).map(({ status }) => status)).toEqual(["running", "running"]);
    expect(Date.now() - before).toBeLessThan(20_000);
  });
});

it("the key goes to the API's own address only, and never after a redirect", async () => {
  const other = await serve((_, response) => response.end("bytes"));
  const { novitora, seen } = await setup((request, response) =>
    request.path.startsWith("/v1/account")
      ? response.writeHead(302, { location: `${other.url}/steal` }).end()
      : json(response, 200, job("succeeded", { output_count: 1, download_url: `${other.url}/d/x.pdf` })),
  );
  await (await novitora.download("job_1")).bytes();
  await expect(novitora.account.get()).rejects.toMatchObject({ status: 302 });
  expect(seen.every((one) => one.headers.authorization === "Bearer nvt_live_eu_x")).toBe(true);
  expect(other.seen).toHaveLength(1);
  expect(other.seen[0]?.headers.authorization).toBeUndefined();
  await other.close();
});

it("says once that something is outdated, however many jobs there are", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const { novitora } = await setup((request, response) =>
    json(response, 201, job("succeeded"), {
      deprecation: "@1893456000",
      ...(request.method === "POST" && {
        sunset: "Wed, 01 Jan 2031 00:00:00 GMT",
        link: '<https://novitora.com/next>; rel="next", <https://novitora.com/docs/2-0-1>; rel="deprecation"',
      }),
    }),
  );
  const { baseURL } = novitora;
  for (const id of ["job_1", "job_2", "job_3"]) await new Novitora({ apiKey: "nvt_live_eu_x", baseURL }).jobs.get(id);
  await novitora.files.get("file_1");
  // A page of its own is about one thing, such as this version of the library, in whatever call it comes.
  for (const tool of ["convert", "compress-pdf"] as const)
    await novitora.start(tool, { file: LINK, to: "pdf" } as never);
  const told = warn.mock.calls.map(([text]) => String(text).replace(/\(.*/, "(…"));
  warn.mockRestore();
  expect(told).toEqual([
    "Novitora: something in GET /v1/jobs/{id} is outdated. See https://novitora.com/docs/api/changelog. " +
      `It was sent by novitora-node/${VERSION} (…`,
    expect.stringContaining("in GET /v1/files/{id} is outdated. See https://novitora.com/docs/api/changelog."),
    "Novitora: something in POST /v1/tools/convert is outdated and stops working on Wed, 01 Jan 2031 00:00:00 GMT. " +
      `See https://novitora.com/docs/2-0-1. It was sent by novitora-node/${VERSION} (…`,
  ]);
});

it("says what calls, with the runtime and the system", async () => {
  const { url, seen } = await setup((_, response) => json(response, 200, {}));
  await new Novitora({ apiKey: "nvt_live_eu_x", baseURL: url, userAgent: "my-plugin/1.2.0" }).account.get();
  const { node } = process.versions;
  expect(seen[0]?.headers["user-agent"]).toBe(
    `my-plugin/1.2.0 novitora-node/${VERSION} (Node.js/${node}; ${process.platform} ${process.arch})`,
  );
});

it("a header that cannot be sent is a slip, not a broken connection, and its value is not shown", async () => {
  const { url, novitora, seen } = await setup((_, response) => json(response, 200, {}));
  const make = (more: object) => new Novitora({ apiKey: "nvt_live_eu_x", baseURL: url, ...more });
  for (const call of [
    () => make({ headers: { "x-gateway": "hidden\n" } }).account.get(),
    () => make({ userAgent: "hidden\nplugin" }).account.get(),
    () => novitora.account.get({ headers: { "x-gateway": "hidden\n" } }),
  ]) {
    const error = await call().then(null, (e) => e);
    expect(error).toBeInstanceOf(NovitoraError);
    expect(error.message).toMatch(/^The header "(x-gateway|user-agent)" has a character/);
    expect(inspect(error)).not.toContain("hidden");
  }
  expect(seen).toHaveLength(0);
});

it("every slip in a call is an error of ours", async () => {
  const { url, novitora, seen } = await setup((_, response) => json(response, 200, {}));
  const circle: Record<string, unknown> = {};
  circle.circle = circle;
  const read = new Response("a");
  await read.text();
  for (const [slip, words] of [
    [() => new Novitora({ apiKey: 5 as never, baseURL: url }), "`apiKey` is a text"],
    [() => new Novitora({ apiKey: (() => 5) as never, baseURL: url }).account.get(), "`apiKey` is a text"],
    [() => novitora.wait(undefined as never), "wait() takes a job"],
    [() => novitora.download(null as never), "download() takes a job"],
    [() => novitora.request("GET", undefined as never), "has to begin with /"],
    [() => novitora.request(undefined as never, "/v1/jobs"), "The method is a text"],
    [() => novitora.request("", "/v1/jobs"), "The method is a text"],
    [() => novitora.account.get({ headers: { "x-trace": undefined as never } }), 'The header "x-trace" has no value'],
    [() => novitora.start("convert", { ...INPUT, circle } as never), "cannot be sent as JSON"],
    [() => novitora.start("convert", { file: new Blob(["a"]), to: "pdf", circle } as never), "cannot be sent as JSON"],
    [() => novitora.start("convert", { file: read, to: "pdf" }), "was read already"],
  ] as [() => unknown, string][]) {
    const error = await (async () => slip())().then(null, (e) => e);
    expect(error).toBeInstanceOf(NovitoraError);
    expect(error.message).toContain(words);
  }
  expect(seen).toHaveLength(0);
});

it("a broken connection says to where, and what to look at", async () => {
  const at = (baseURL: string, more: object = {}) =>
    new Novitora({ apiKey: "nvt_live_eu_x", baseURL, retries: false, ...more }).account.get().then(null, (e) => e);
  const { url } = await setup(() => {});
  const { host } = new URL(url);
  expect((await at("http://localhost:1")).message).toMatch(
    /^The connection to localhost:1 failed: .*ECONNREFUSED.*HTTPS_PROXY/,
  );
  expect((await at("http://nobody.invalid")).message).toMatch(/^The connection to nobody\.invalid failed: .*the name/);
  const late = await at(url, { timeout: 40 });
  expect(late).toBeInstanceOf(APITimeoutError);
  expect(late.message).toBe(`${host} did not answer within 0.04 seconds.`);
});

it("a web page that comes instead of the API's answer is no answer", async () => {
  const { novitora, seen } = await setup((_, response) =>
    response.writeHead(200, { "content-type": "text/html" }).end("<html>Sign in to the Wi-Fi of this hotel</html>"),
  );
  for (const call of [
    () => novitora.start("convert", INPUT),
    () => novitora.account.get(),
    () => novitora.jobs.list(),
    () => novitora.jobs.delete("job_1"),
  ]) {
    const error = await call().then(null, (e) => e);
    expect(error).toBeInstanceOf(APIConnectionError);
    expect(error.message).toContain("Sign in to the Wi-Fi");
  }
  expect(seen).toHaveLength(12);
});

it.each([
  [
    "a page",
    `<html><script>go("/x?token=hidden")</script><a href=/dl/hidden>Sign in</a> to the Wi-Fi at https://hidden.test/a or /files/hidden?x=1</html>`,
  ],
  ["a tag with a > in it", '<a title="A > B" href=/dl/hidden>Sign in</a>'],
  ["quoted words", 'Go to "/dl/hidden", (/dl/hidden) or ./dl/hidden with the code hidden_0123456789_0123456789'],
  ["broken JSON", '{"object":"webhook","secret":"hidden'],
  ["a list", ' ["hidden"]'],
  ["an error of somebody else", '{"error":{"message":"Sign in","code":"sign_in"}}'],
])("an error shows no link and no secret of %s that came as the answer", async (what, body) => {
  for (const status of body.includes('"error"') ? [302, 500] : [200, 302, 500]) {
    const { novitora } = await setup((_, response) =>
      response.writeHead(status, { location: "https://hidden.test/a?b=c" }).end(body),
    );
    const error = await novitora.account.get().then(null, (e) => e);
    expect(error).toBeInstanceOf(NovitoraError);
    expect(inspect(error)).not.toContain("hidden");
    if (what === "a page") expect(error.message).toContain("Sign in to the Wi-Fi at");
    if (status !== 200) expect(error.headers.get("location")).toContain("hidden");
    if (status !== 200 && body.includes("hidden")) expect(String(error.body)).toContain("hidden"); // for a program that asks for it
    await close?.();
  }
});

it("a strange answer keeps nobody busy", () => {
  const began = performance.now();
  for (const one of ["?", "<", "<script", "=", "a", " "]) quoted(one.repeat(1_000_000));
  expect(performance.now() - began).toBeLessThan(1_000);
});

it("only what has nothing to say may answer without a body", async () => {
  const { novitora, seen } = await setup((_, response) => response.writeHead(204).end());
  for (const call of [
    () => novitora.start("convert", INPUT),
    () => novitora.jobs.get("job_1"),
    () => novitora.wait("job_1", { maxWait: 0 }),
  ])
    await expect(call()).rejects.toBeInstanceOf(APIConnectionError);
  const before = seen.length;
  await novitora.jobs.delete("job_1");
  await novitora.request("POST", "/v1/something-new");
  expect(seen).toHaveLength(before + 2);
});

it("a status that there cannot be is an error, not the end of the program", async () => {
  const { novitora } = await setup((_, response) => response.writeHead(999).end());
  await expect(novitora.account.get()).rejects.toBeInstanceOf(APIConnectionError);
});

it("never shows the key or the headers", () => {
  const novitora = new Novitora({ apiKey: "nvt_live_eu_secret", headers: { "x-gateway": "another-secret" } });
  for (const thing of [novitora, novitora.jobs, novitora.jobs.list()]) {
    expect(`${inspect(thing, { depth: 9, showHidden: true })}${JSON.stringify(thing)}`).not.toContain("secret");
  }
});

it("a key that no request can carry is refused at once, without repeating it", async () => {
  const broken = "nvt_live_eu_one\nnvt_live_eu_two";
  expect(() => new Novitora({ apiKey: broken })).toThrow(NovitoraError);
  const { novitora, seen, url } = await setup((_, response) => json(response, 200, {}), { apiKey: () => broken });
  const error = await novitora.account.get().catch((e) => e);
  expect(error).toBeInstanceOf(NovitoraError);
  expect(error.message).not.toContain("nvt_live_eu_one");
  expect(seen).toHaveLength(0);
  // A file with a key in it often ends with an empty line.
  await new Novitora({ apiKey: "nvt_live_eu_x\n", baseURL: url }).account.get();
  expect(seen[0]?.headers.authorization).toBe("Bearer nvt_live_eu_x");
});

it("an option that does not exist is refused before anything is sent", async () => {
  const made = () => new Novitora({ apiKey: "nvt_test_eu_x", baseUrl: "http://127.0.0.1:1" } as object);
  expect(made).toThrow("There is no option called baseUrl.");
  const { novitora, seen } = await setup((_, response) => json(response, 200, job("succeeded")));
  const [mine, long] = [{ idempotency_key: "mine" }, { maxwait: 5, signal: undefined }];
  await expect(novitora.run("convert", INPUT, mine as object)).rejects.toThrow(
    "There is no option called idempotency_key.",
  );
  await expect(novitora.wait("job_1", long as object)).rejects.toThrow("There is no option called maxwait.");
  await expect(novitora.wait(job("succeeded") as never, long as object)).rejects.toThrow("option called maxwait");
  await expect(novitora.start("convert", INPUT, { maxWait: 5 } as object)).rejects.toThrow("option called maxWait");
  await expect(novitora.files.upload(new Blob(["pdf"]), mine as object)).rejects.toThrow("no option called");
  await expect((async () => await novitora.jobs.list({}, mine as object))()).rejects.toThrow("no option called");
  expect(seen).toHaveLength(0);
  await novitora.account.get({ wait: undefined } as object); // no value, so nobody expects anything of it
  expect(() => fromPath("/tmp/upload-1", { filename: "a.docx" } as object)).toThrow("option called filename");
  const old = { secret: "whsec_AAAA", toleranceSeconds: 30 };
  await expect(verifyWebhook("{}", {}, old as object)).rejects.toThrow("option called toleranceSeconds");
});

it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, "60" as never])(
  "a time limit of %s is refused at once",
  async (timeout) => {
    expect(() => new Novitora({ apiKey: "nvt_live_eu_x", timeout })).toThrow("timeout is a number");
    const { novitora, seen } = await setup((_, response) => json(response, 200, {}));
    await expect(novitora.account.get({ timeout })).rejects.toThrow("timeout is a number");
    expect(seen).toHaveLength(0);
    await novitora.account.get({ timeout: 3e9 }); // more than a timer can count
  },
);

it.each([-1, Number.NaN, "3000" as never])("a maxWait of %s is refused at once", async (maxWait) => {
  const { novitora, seen } = await setup((_, response) => json(response, 200, job("succeeded")));
  await expect(novitora.run("convert", INPUT, { maxWait })).rejects.toThrow("maxWait is a number");
  expect(seen).toHaveLength(0);
  expect((await novitora.run("convert", INPUT, { maxWait: Number.POSITIVE_INFINITY })).status).toBe("succeeded");
});

it("an error of another copy of the library is known too", async () => {
  const other = (await import("../src/errors.js?another-copy" as string)) as typeof import("../src/errors.js");
  const limited = new other.RateLimitError(429, undefined, new Headers());
  expect(limited).toBeInstanceOf(RateLimitError);
  expect(limited).toBeInstanceOf(APIError);
  expect(limited).toBeInstanceOf(NovitoraError);
  expect(limited).not.toBeInstanceOf(NotFoundError);
  class Mine extends NovitoraError {}
  expect(new Mine()).toBeInstanceOf(Mine);
  expect(new Mine()).toBeInstanceOf(other.NovitoraError);
  expect(limited).not.toBeInstanceOf(Mine);
  expect(new Error("x")).not.toBeInstanceOf(NovitoraError);
});

it("a header of the caller's never stands beside one of ours", async () => {
  const { url, seen } = await setup((_, response) => json(response, 200, {}));
  const headers = { "User-Agent": "x", Authorization: "Basic x", "X-Team": "one" };
  await new Novitora({ apiKey: "nvt_live_eu_x", baseURL: url, headers }).account.get({ headers: { "x-team": "two" } });
  expect(seen[0]?.headers["user-agent"]).toMatch(/^novitora-node/);
  expect(seen[0]?.headers).toMatchObject({ authorization: "Bearer nvt_live_eu_x", "x-team": "two" });
});

it("a key of one's own network needs an address, and an address may have a path", async () => {
  for (const baseURL of [undefined, "https://api.novitora.com/v1"])
    expect(() => new Novitora({ apiKey: "nvt_live_self_x", baseURL })).toThrow("baseURL");
  for (const baseURL of [
    "", // a setting that is missing: it must not mean our address
    "api.example.com",
    "file:///etc",
    "https://",
    "https://me:hidden@a.example",
    "https://a:b/v1",
    "https://a.example:99999",
    "https://[a]",
  ]) {
    expect(() => new Novitora({ apiKey: null, baseURL })).toThrow(/^(?!.*hidden)baseURL has to be a whole address/);
  }
  expect(new Novitora({ apiKey: null, baseURL: "http://[::1]:8080/a/v1/" }).baseURL).toBe("http://[::1]:8080/a");
  expect(new Novitora({ apiKey: null, baseURL: "http://api.novitora.com/v1" }).baseURL).toBe(
    "https://api.novitora.com",
  );
  const { url, seen } = await setup((_, response) => json(response, 200, {}));
  await new Novitora({ apiKey: "nvt_live_self_x", baseURL: `${url}/gateway/` }).account.get();
  await new Novitora({ apiKey: "nvt_live_eu_x", baseURL: `${url}/v1/` }).account.get(); // as the docs write addresses
  expect(seen.map((one) => one.path)).toEqual(["/gateway/v1/account", "/v1/account"]);
});
