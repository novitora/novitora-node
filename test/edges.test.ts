// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).

// The exact edges of the rules: the last value that passes and the first that does not. No server and no real pause: a
// test gives the answers itself, and hears how long the library would have waited.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { didNothing, isBroken, retryAfterSeconds } from "../src/errors.js";
import { formOf, openFile, referenceOf, uploadLimiter } from "../src/files.js";
import {
  AbortError,
  APIConnectionError,
  APIError,
  APITimeoutError,
  AuthenticationError,
  ConflictError,
  InvalidRequestError,
  JobFailedError,
  NotFoundError,
  Novitora,
  NovitoraError,
  PaymentRequiredError,
  PermissionDeniedError,
  RateLimitError,
  ServerError,
  WebhookVerificationError,
} from "../src/node.js";
import { type FetchLike, runtime } from "../src/runtime.js";
import {
  type CallSpec,
  type ClientOptions,
  keyed,
  pauseBefore,
  type RequestOptions,
  repeatKeyOf,
  sleep,
  Transport,
  uploadKey,
} from "../src/transport.js";
import { batch, failure, job } from "./server.js";

const HOME = "https://api.test";
const KEY = "nvt_live_eu_x";
type Init = Parameters<FetchLike>[1];
interface Sent extends Init {
  url: string;
}
type Reply = Response | Error | ((sent: Sent) => Response | Promise<Response>);

/** The answers one after the other; the last one stays. */
const answers = (...replies: Reply[]) => {
  const sent: Sent[] = [];
  const fetch: FetchLike = async (url, init) => {
    const one = { url, ...init };
    sent.push(one);
    const reply = replies[Math.min(sent.length, replies.length) - 1] as Reply;
    if (reply instanceof Error) throw reply;
    return typeof reply === "function" ? reply(one) : reply.clone();
  };
  return { fetch, sent };
};
const ok = (body: unknown = {}, headers: Record<string, string> = {}, status = 200) =>
  new Response(status === 204 ? null : JSON.stringify(body), { status, headers });
const no = (status: number, body: unknown = failure("x"), headers: Record<string, string> = {}) =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers });

/** Every timer that was set, in milliseconds. Those up to `rings` ring at once, the others never do. */
let timers: { ms: number; isOver: boolean }[] = [];
let rings = 120_000;
/** The clock that nobody can set. It goes on by what was slept. */
let clock = 0;
const pauses = () => timers.filter(({ ms }) => ms > 0).map(({ ms }) => ms);

beforeEach(() => {
  timers = [];
  rings = 120_000;
  clock = 1_000;
  vi.stubEnv("NOVITORA_API_KEY", undefined);
  vi.stubEnv("NOVITORA_BASE_URL", undefined);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});
/** `limits`: the timers of requests, told by their length, which never ring here. */
const stopClock = (limits: number[] = [60_000]) => {
  vi.spyOn(performance, "now").mockImplementation(() => clock);
  vi.spyOn(Math, "random").mockReturnValue(0);
  const all = new Map<number, { ms: number; isOver: boolean }>();
  vi.stubGlobal("setTimeout", ((run: () => void, ms = 0) => {
    const one = { ms, isOver: false };
    timers.push(one);
    all.set(timers.length, one);
    if (ms <= rings && !limits.includes(ms))
      queueMicrotask(() => {
        if (one.isOver) return;
        clock += ms;
        one.isOver = true;
        run();
      });
    return timers.length;
  }) as unknown as typeof setTimeout);
  vi.stubGlobal("clearTimeout", ((id: number) => {
    const one = all.get(id);
    if (one) one.isOver = true;
  }) as unknown as typeof clearTimeout);
};

const client = (fetch: FetchLike, options: ClientOptions = {}) =>
  new Transport({ apiKey: KEY, baseURL: HOME, fetch, ...options });
const get = (path = "/v1/account", more: Partial<CallSpec> = {}): CallSpec => ({ method: "GET", path, ...more });
const post = (more: Partial<CallSpec> = {}): CallSpec => ({ method: "POST", path: "/v1/x", json: {}, ...more });
const caught = async (work: Promise<unknown> | (() => unknown)): Promise<NovitoraError & Record<string, unknown>> => {
  try {
    await (typeof work === "function" ? work() : work);
  } catch (error) {
    return error as NovitoraError & Record<string, unknown>;
  }
  throw new Error("nothing went wrong");
};

describe("where a request goes", () => {
  it.each([
    ["https://gw.test///", "https://gw.test"],
    ["https://gw.test/v1", "https://gw.test"],
    ["https://gw.test/v1/", "https://gw.test"],
    ["https://gw.test/v1/files", "https://gw.test/v1/files"],
    ["http://novitora.com", "https://novitora.com"],
    ["http://api.novitora.com", "https://api.novitora.com"],
    ["HTTP://API.Novitora.com:8080/x", "https://API.Novitora.com:8080/x"],
    ["http://api.novitora.com/x", "https://api.novitora.com/x"],
    ["http://novitora.company", "http://novitora.company"],
    ["http://notnovitora.com", "http://notnovitora.com"],
    ["https://gw.test/to/http://api.novitora.com", "https://gw.test/to/http://api.novitora.com"],
    ["http://[::1]:8080", "http://[::1]:8080"],
  ])("%s is %s", (given, meant) => {
    expect(client(answers(ok()).fetch, { baseURL: given }).baseURL).toBe(meant);
  });

  it.each(["", "gw.test", "ftp+http://gw.test", "https://me:pass@gw.test", "https://gw.test/?a", "https://gw.test:x"])(
    "%j is no address",
    async (baseURL) => {
      const error = await caught(() => client(answers(ok()).fetch, { baseURL }));
      expect(error).toBeInstanceOf(NovitoraError);
      expect(error.message).not.toContain("pass@");
    },
  );

  it("an address without canParse, as in older browsers", () => {
    const { canParse } = URL;
    Object.assign(URL, { canParse: undefined });
    try {
      expect(client(answers(ok()).fetch).baseURL).toBe(HOME);
    } finally {
      Object.assign(URL, { canParse });
    }
  });

  it("the environment names the address and the key", async () => {
    vi.stubEnv("NOVITORA_API_KEY", " nvt_live_eu_env ");
    vi.stubEnv("NOVITORA_BASE_URL", "https://env.test");
    const { fetch, sent } = answers(ok());
    await new Transport({ fetch }).json(get());
    expect(sent[0]?.url).toBe("https://env.test/v1/account");
    expect(sent[0]?.headers.authorization).toBe("Bearer nvt_live_eu_env");
  });

  it("what is in the query, and what is left out of it", async () => {
    const { fetch, sent } = answers(ok());
    const query = { a: undefined, b: null, c: ["x", "y"], d: false, e: 0 };
    await client(fetch).json(get("///v1//jobs", { query }));
    expect(sent[0]?.url).toBe(`${HOME}/v1//jobs?c=x%2Cy&d=false&e=0`);
  });

  it.each([["https://files.test/a"], ["HTTP://files.test/a"]])(
    "%s gets neither key nor header of ours",
    async (path) => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const { fetch, sent } = answers(new Response("ok", { headers: { deprecation: "@1" } }));
      await expect(client(fetch, { headers: { "x-gateway": "1" } }).json(get(path))).resolves.toBeUndefined();
      expect(sent[0]?.headers).not.toHaveProperty("authorization");
      expect(sent[0]?.headers).not.toHaveProperty("x-gateway");
      expect(warn).not.toHaveBeenCalled();
    },
  );

  it("a path with an address in it is a path", async () => {
    const { fetch, sent } = answers(ok());
    await client(fetch).json(get("/v1/x/https://files.test/a"));
    expect(sent[0]?.url).toBe(`${HOME}/v1/x/https://files.test/a`);
    expect(sent[0]?.headers.authorization).toBe(`Bearer ${KEY}`);
  });

  it.each(["", ".", "..", 5, undefined])("%j is no id, and nothing is sent", async (id) => {
    const { fetch, sent } = answers(ok(job("succeeded")));
    const novitora = new Novitora({ apiKey: KEY, baseURL: HOME, fetch });
    expect(await caught(() => novitora.jobs.get(id as string))).toBeInstanceOf(NovitoraError);
    expect(sent).toHaveLength(0);
  });

  it("an id is one part of the address, whatever stands in it", async () => {
    const { fetch, sent } = answers(ok(job("succeeded")));
    await new Novitora({ apiKey: KEY, baseURL: HOME, fetch }).jobs.get("../a?b");
    expect(sent[0]?.url).toBe(`${HOME}/v1/jobs/..%2Fa%3Fb`);
  });
});

describe("what a request carries", () => {
  it("a call without a body has none, and no type of one", async () => {
    const { fetch, sent } = answers(ok());
    await client(fetch).json(get());
    expect(sent[0]).not.toHaveProperty("body");
    expect(sent[0]?.headers).not.toHaveProperty("content-type");
    expect(sent[0]?.redirect).toBe("manual");
    expect(sent[0]?.method).toBe("GET");
  });

  it("JSON is told as such", async () => {
    const { fetch, sent } = answers(ok());
    await client(fetch).json(post({ json: { a: 1 } }));
    expect(sent[0]?.headers["content-type"]).toBe("application/json");
    expect(sent[0]?.body).toBe('{"a":1}');
  });

  it("a call that needs no key sends none, and works without one", async () => {
    const { fetch, sent } = answers(ok());
    await client(fetch).json(get("/v1/formats", { auth: false }));
    await client(fetch, { apiKey: null }).json(get("/v1/formats", { auth: false }));
    for (const one of sent) expect(one.headers).not.toHaveProperty("authorization");
  });

  it("of two headers that differ in case the later one counts", async () => {
    const { fetch, sent } = answers(ok());
    const transport = client(fetch, { headers: { "X-One": "client", "X-Two": "client" } });
    await transport.json(get("/v1/account", { headers: { "x-two": "call" } }), { headers: { "x-ONE": "request" } });
    expect(sent[0]?.headers).toMatchObject({ "x-one": "request", "x-two": "call" });
    expect(Object.keys(sent[0]?.headers ?? {})).toEqual(
      Object.keys(sent[0]?.headers ?? {}).map((x) => x.toLowerCase()),
    );
  });

  it("a function gives the key, and what it gives is looked at", async () => {
    const { fetch, sent } = answers(ok());
    await client(fetch, { apiKey: async () => " nvt_tmp_eu_y\n" }).json(get());
    expect(sent[0]?.headers.authorization).toBe("Bearer nvt_tmp_eu_y");
    for (const apiKey of [() => "", async () => undefined as never, () => "two\nlines", null]) {
      expect(await caught(client(fetch, { apiKey }).json(get()))).toBeInstanceOf(NovitoraError);
    }
    expect((await caught(client(fetch, { apiKey: null }).json(get()))).message).toContain("There is no API key");
    expect((await caught(client(fetch, { apiKey: () => "two\nlines" }).json(get()))).message).toContain("line break");
    expect(sent).toHaveLength(1);
  });

  it("a key for one's own network goes nowhere else", async () => {
    const { fetch } = answers(ok());
    const ours = { baseURL: "https://api.novitora.com" };
    expect((await caught(() => client(fetch, { ...ours, apiKey: "nvt_live_self_x" }))).message).toContain(
      "own network",
    );
    expect(client(fetch, { apiKey: "nvt_live_self_x" }).baseURL).toBe(HOME);
    expect(client(fetch, { ...ours, apiKey: "x_nvt_live_self_x" }).baseURL).toBe(ours.baseURL);
  });

  it("in a web page a key is refused, a pass is not, and there is no header of ours", async () => {
    vi.stubGlobal("window", {});
    vi.stubGlobal("document", {});
    const { fetch, sent } = answers(ok());
    expect((await caught(() => client(fetch))).message).toContain("web page");
    await client(fetch, { apiKey: "nvt_tmp_eu_x" }).json(get());
    await client(fetch, { dangerouslyAllowBrowser: true }).json(get());
    await client(fetch, { apiKey: "my_nvt_x" }).json(get());
    expect(sent).toHaveLength(3);
    for (const one of sent) expect(one.headers).not.toHaveProperty("user-agent");
  });

  it("without any fetch it says so", async () => {
    const { fetch } = runtime;
    runtime.fetch = undefined;
    try {
      expect((await caught(() => new Transport({ apiKey: KEY }))).message).toContain("no fetch");
    } finally {
      runtime.fetch = fetch;
    }
  });
});

describe("repeat keys", () => {
  it.each(["a", "~".repeat(255), " a "])("%j is one", (key) => {
    expect(repeatKeyOf({ idempotencyKey: key })).toBe(key);
  });
  it.each(["", " ", "a".repeat(256), "ключ", "жa", "aж", "a\n", "\na", 5, null])("%j is none", async (key) => {
    const error = await caught(() => repeatKeyOf({ idempotencyKey: key as string }));
    expect(error).toBeInstanceOf(NovitoraError);
    expect(error.message).toContain("idempotencyKey");
  });

  // The same three in novitora-python: a program that changes its language must not pay again.
  it.each([[["order-7", "file", 0]], [["order-7", "files", 3]], [['ключ "x"', "files", 0]]] as [
    [string, string, number],
  ][])("an upload's key is made of %j", async (parts) => {
    const { createHash } = await import("node:crypto");
    const wanted = createHash("sha256").update(JSON.stringify(parts)).digest("hex");
    expect(await uploadKey(...parts)).toBe(`sdk-${wanted}`);
    expect(await uploadKey(...parts)).toHaveLength(68);
  });

  it("stands only on errors of ours", async () => {
    const slip = new TypeError("a slip");
    await expect(keyed("order-7", () => Promise.reject(slip))).rejects.toBe(slip);
    expect(slip).not.toHaveProperty("idempotencyKey");
    const ours = new NovitoraError("x");
    await expect(keyed("order-7", () => Promise.reject(ours))).rejects.toBe(ours);
    expect(ours.idempotencyKey).toBe("order-7");
  });
});

describe("pauses and limits", () => {
  it("a minute is still waited, a second more goes to the caller", () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    const pauseFor = (seconds: string) => pauseBefore(1, new Headers({ "retry-after": seconds }));
    expect(pauseFor("60")).toBe(60_000);
    expect(pauseFor("61")).toBeUndefined();
    expect(pauseFor("2")).toBe(2000);
    expect([1, 2, 3, 4, 5, 6, 60].map((tried) => pauseBefore(tried))).toEqual(
      [1, 4, 8, 15, 30, 30, 30].map((seconds) => seconds * 750),
    );
  });

  it("three tries, with a second and four between them", async () => {
    stopClock();
    const { fetch, sent } = answers(new Error("gone"));
    const error = await caught(client(fetch).json(get()));
    expect(error).toBeInstanceOf(APIConnectionError);
    expect(sent).toHaveLength(3);
    expect(pauses()).toEqual([60_000, 750, 60_000, 3_000, 60_000]);
    expect(timers.every(({ isOver }) => isOver)).toBe(true);
  });

  it("a body gets the time that the slowest line needs, and a held answer its own", async () => {
    stopClock([60_000, 85_000, 160_000, 2 ** 31 - 1]);
    const { fetch } = answers(ok());
    await client(fetch).json(get("/v1/x", { hold: 25 }));
    await client(fetch).json(post({ json: undefined, body: new Blob([new Uint8Array(1_600_000)]) }));
    await client(fetch, { timeout: 2 ** 40 }).json(get());
    await client(fetch).json(get(), { timeout: 5 });
    expect(pauses()).toEqual([85_000, 160_000, 2 ** 31 - 1, 5]);
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, "5"])("%j is no time limit", async (timeout) => {
    const { fetch, sent } = answers(ok());
    expect((await caught(() => client(fetch, { timeout: timeout as number }))).message).toContain("timeout");
    expect((await caught(client(fetch).json(get(), { timeout: timeout as number }))).message).toContain("timeout");
    expect(sent).toHaveLength(0);
  });

  it("the limit ends when the answer is there, so a long result may take its time", async () => {
    stopClock();
    const { fetch } = answers(ok());
    let isOverThen = false;
    await client(fetch).send(get(), {}, async (_, opened) => {
      opened();
      isOverThen = timers[0]?.isOver ?? false;
    });
    expect(isOverThen).toBe(true);
  });

  it("an answer that comes too late is a time-out", async () => {
    const hang = (one: Sent) =>
      new Promise<Response>((_, reject) => one.signal?.addEventListener("abort", () => reject(new Error("stopped"))));
    const { fetch, sent } = answers(hang);
    const error = await caught(client(fetch).json(get(), { timeout: 5, retries: false }));
    expect(error).toBeInstanceOf(APITimeoutError);
    expect(sent).toHaveLength(1);
  });

  // One of many: the API says when to come back, and that is no try. But not for more than five minutes in all.
  it.each([
    [[100], "50", 3],
    [[90], "50", 3],
    [[120], "60", 2],
    [[1], undefined, 3],
  ])("patience: each answer after %j s says %s, and there are %i tries", async ([step], wait, tries) => {
    stopClock([61_000]);
    const { fetch, sent } = answers(() => {
      clock = 1_000 + sent.length * (step as number) * 1000;
      return no(503, failure("temporarily_unavailable", true), wait ? { "retry-after": wait } : {});
    });
    expect(
      await caught(client(fetch, { timeout: 61_000 }).json(post({ patient: true, takesKey: true }))),
    ).toBeInstanceOf(ServerError);
    expect(sent).toHaveLength(tries);
  });

  it("without repeats even patience sends once", async () => {
    stopClock();
    const { fetch, sent } = answers(no(503, failure("x", true), { "retry-after": "1" }));
    await caught(client(fetch).json(post({ patient: true, takesKey: true }), { retries: false }));
    expect(sent).toHaveLength(1);
  });
});

describe("what is sent again", () => {
  const triesOf = async (status: number, call: CallSpec) => {
    stopClock();
    const { fetch, sent } = answers(no(status), ok());
    await client(fetch)
      .json(call)
      .catch(() => {});
    vi.unstubAllGlobals();
    return sent.length;
  };
  it.each([
    [408, 2, 1],
    [425, 2, 2],
    [429, 2, 2],
    [499, 1, 1],
    [500, 2, 1],
    [503, 2, 2],
    [599, 2, 1],
    [400, 1, 1],
    [404, 1, 1],
    [302, 1, 1],
  ])("after %i: %i tries, and %i where twice would matter", async (status, usual, careful) => {
    expect(await triesOf(status, get())).toBe(usual);
    expect(await triesOf(status, post({ repeat: "refused" }))).toBe(careful);
    expect(await triesOf(status, post({ repeat: "refused", takesKey: true }))).toBe(usual);
  });

  it("only a delete that comes back with 404 was done by an earlier try", async () => {
    stopClock();
    const second = async (method: string, status: number) => {
      const { fetch } = answers(new Error("gone"), no(status));
      return client(fetch)
        .json({ method, path: "/v1/jobs/job_1" })
        .then(
          () => "done",
          (error) => error.status,
        );
    };
    expect(await second("DELETE", 404)).toBe("done");
    expect(await second("GET", 404)).toBe(404);
    expect(await second("DELETE", 403)).toBe(403);
  });
});

describe("a stop by the caller", () => {
  it("before the start sends nothing", async () => {
    const { fetch, sent } = answers(ok());
    const error = await caught(client(fetch).json(get(), { signal: AbortSignal.abort() }));
    expect(error).toBeInstanceOf(AbortError);
    expect(sent).toHaveLength(0);
  });

  it("while the request is on its way is no broken connection, and is not tried again", async () => {
    const stop = new AbortController();
    const { fetch, sent } = answers((one) => {
      stop.abort();
      return Promise.reject(one.signal?.reason);
    });
    expect(await caught(client(fetch).json(get(), { signal: stop.signal }))).toBeInstanceOf(AbortError);
    expect(sent).toHaveLength(1);
  });

  it("in a pause ends it at once", async () => {
    const stop = new AbortController();
    const { fetch, sent } = answers(() => {
      setTimeout(() => stop.abort(), 5);
      return no(503, failure("x", true), { "retry-after": "50" });
    });
    const began = Date.now();
    expect(await caught(client(fetch).json(get(), { signal: stop.signal }))).toBeInstanceOf(AbortError);
    expect(sent).toHaveLength(1);
    expect(Date.now() - began).toBeLessThan(20_000);
  });

  it("sleep leaves nothing behind", async () => {
    await expect(sleep(50_000, AbortSignal.abort())).rejects.toBeInstanceOf(AbortError);
    const stop = new AbortController();
    const [added, removed] = (["addEventListener", "removeEventListener"] as const).map((name) =>
      vi.spyOn(stop.signal, name),
    );
    await sleep(1, stop.signal);
    expect(added?.mock.calls[0]?.[0]).toBe("abort");
    expect(removed?.mock.calls[0]?.slice(0, 2)).toEqual(added?.mock.calls[0]?.slice(0, 2));
    stopClock();
    rings = 0;
    const long = sleep(50_000, stop.signal);
    stop.abort();
    await expect(long).rejects.toBeInstanceOf(AbortError);
    expect(timers.at(-1)?.isOver).toBe(true);
  });
});

describe("what an answer is", () => {
  it.each([
    ["null", "null"],
    ["[]", "JSON that cannot be used"],
    ['"text"', '"text"'],
    ["5", "5"],
    ["", "nothing"],
    ["<html>", "a page without words"],
  ])("%j is none of the API", async (body, words) => {
    const { fetch } = answers(new Response(body));
    const error = await caught(client(fetch).json(get(), { retries: false }));
    expect(error).toBeInstanceOf(APIConnectionError);
    expect(error.message).toContain(words);
  });
  it("204 after a DELETE is nothing", async () => {
    const call = { ...get(), method: "DELETE" };
    await expect(client(answers(ok(null, {}, 204)).fetch).json(call)).resolves.toBeUndefined();
  });

  it("why a connection broke is said, and kept", async () => {
    const say = async (cause: unknown) => {
      const fetch: FetchLike = () => Promise.reject(cause);
      return caught(client(fetch).json(get(), { retries: false }));
    };
    const inner = new Error("no route", { cause: "text" });
    expect((await say(new Error("fetch failed", { cause: inner }))).message).toContain("failed: no route");
    expect((await say(inner)).message).toContain("failed: no route");
    expect((await say(inner)).cause).toBe(inner);
    for (const nothing of ["text", new Error(""), { message: "odd" }])
      expect((await say(nothing)).message).not.toMatch(/text|undefined|odd|: *$/);
    expect(new APIConnectionError().message).toBe("The connection failed.");
  });
});

describe("a call that is outdated", () => {
  const told = async (path: string, headers: Record<string, string>) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { fetch } = answers(ok({}, { deprecation: "@1", ...headers }));
    await client(fetch).json(get(path));
    const [text] = warn.mock.calls.at(-1) ?? [];
    warn.mockRestore();
    return text === undefined ? undefined : /\b(GET \S+).* (https:\S+)\. /.exec(String(text))?.slice(1);
  };
  const usual = "https://novitora.com/docs/api/changelog";
  it("is named without ids and query, with the page that explains it", async () => {
    expect(await told("/v1/edges/job_Ab12?wait=5&b=1", {})).toEqual(["GET /v1/edges/{id}", usual]);
    expect(await told("/v1/edges/job_Ab13", {})).toBeUndefined();
    expect(await told("/v1/edges/job_Ab13/outputs", {})).toEqual(["GET /v1/edges/{id}/outputs", usual]);
    const link = (page: string, rel: string) => ({ link: `<https://novitora.com/${page}>; ${rel}` });
    const page = (name: string) => `https://novitora.com/${name}`;
    expect(await told("/v1/edges/a", link("e1", 'title="x"; rel="deprecation"'))).toEqual([
      "GET /v1/edges/a",
      page("e1"),
    ]);
    expect(await told("/v1/edges/b", link("e2", "rel=deprecation"))).toEqual(["GET /v1/edges/b", page("e2")]);
    expect(await told("/v1/edges/c", link("e3", 'rel="next"'))).toEqual(["GET /v1/edges/c", usual]);
    expect(await told("/v1/edges/d", link("e1", 'rel="deprecation"'))).toBeUndefined();
  });
});

describe("errors", () => {
  it.each([
    [400, InvalidRequestError, "InvalidRequestError"],
    [401, AuthenticationError, "AuthenticationError"],
    [402, PaymentRequiredError, "PaymentRequiredError"],
    [403, PermissionDeniedError, "PermissionDeniedError"],
    [404, NotFoundError, "NotFoundError"],
    [409, ConflictError, "ConflictError"],
    [413, InvalidRequestError, "InvalidRequestError"],
    [415, InvalidRequestError, "InvalidRequestError"],
    [422, InvalidRequestError, "InvalidRequestError"],
    [429, RateLimitError, "RateLimitError"],
    [499, APIError, "APIError"],
    [500, ServerError, "ServerError"],
    [599, ServerError, "ServerError"],
  ])("%i is a %o", (status, kind, name) => {
    const error = APIError.from(status, undefined, new Headers());
    expect(error).toBeInstanceOf(kind);
    expect(error).toBeInstanceOf(APIError);
    expect(error).toBeInstanceOf(NovitoraError);
    expect(error.name).toBe(name);
    const others = [AuthenticationError, ConflictError, NotFoundError, PaymentRequiredError, PermissionDeniedError];
    for (const other of [...others, RateLimitError, ServerError, InvalidRequestError])
      expect(error instanceof other).toBe((other as unknown) === kind);
  });

  it("each has its own name, and a class of somebody else is none of ours", () => {
    const named = [NovitoraError, APIConnectionError, APITimeoutError, AbortError, WebhookVerificationError];
    expect(named.map((Kind) => new Kind("x").name)).toEqual(named.map((Kind) => (Kind as { kind?: string }).kind));
    expect(new NovitoraError("x").name).toBe("NovitoraError");
    expect(new APITimeoutError()).toBeInstanceOf(APIConnectionError);
    for (const other of [null, undefined, 5, new Error("x"), {}]) expect(other instanceof NovitoraError).toBe(false);
    class Mine extends NovitoraError {}
    expect(new Mine("x")).toBeInstanceOf(Mine);
    expect(new Mine("x")).toBeInstanceOf(NovitoraError);
    expect(new NovitoraError("x")).not.toBeInstanceOf(Mine);
    // The one place where two copies of the library find each other's names.
    const kindsOf = (error: object) => (error as Record<symbol, unknown>)[Symbol.for("novitora.kinds")];
    expect(kindsOf(new AbortError())).toEqual(["AbortError", "NovitoraError"]);
    expect(kindsOf(new Mine("x"))).toEqual(["NovitoraError"]);
  });

  it("an answer with everything in it, and one with nothing", () => {
    const detail = {
      code: "c",
      message: "m",
      param: "to",
      retryable: true,
      docs_url: "https://d",
      request_id: "req_b",
    };
    const headers = new Headers({ "request-id": "req_h", "cf-ray": "ray", "retry-after": "7" });
    const full = APIError.from(400, { error: detail }, headers);
    expect(full).toMatchObject({ message: "m", code: "c", param: "to", retryable: true, docsUrl: "https://d" });
    expect(full).toMatchObject({ requestId: "req_b", retryAfter: 7, status: 400, body: { error: detail }, headers });
    const empty = { error: { param: null, docs_url: null, request_id: null } };
    const bare = APIError.from(400, empty, new Headers({ "request-id": "req_h", "cf-ray": "ray" }));
    expect([bare.param, bare.docsUrl, bare.requestId]).toEqual([undefined, undefined, "req_h"]);
    expect(APIError.from(400, empty, new Headers({ "cf-ray": "ray" })).requestId).toBe("ray");
    expect(APIError.from(400, empty, new Headers()).requestId).toBeUndefined();
    expect(APIError.from(500, { error: { retryable: false } }, new Headers()).retryable).toBe(false);
  });

  it.each([
    ["a text", ": a text"],
    ["ab ".repeat(100), `: ${"ab ".repeat(67).slice(0, 200)}`],
    ["x".repeat(300), ": …"], // it could be a secret
    ["", ""],
    [undefined, ""],
    [null, ""],
    [{ error: "text" }, ""],
    [{ error: null }, ""],
    [["a"], ""],
  ])("a body that is no error of ours: %j", (body, end) => {
    const error = APIError.from(418, body, new Headers());
    expect(error.message.split("418")).toEqual([expect.any(String), end]);
    expect([error.code, error.retryable]).toEqual([undefined, false]);
  });

  it("an error keeps what came as text, and nothing when nothing came", async () => {
    const bodyOf = async (body: string) =>
      (await caught(client(answers(no(418, body)).fetch).json(get()))).body as unknown;
    expect(await bodyOf("<html>")).toBe("<html>");
    expect(await bodyOf("")).toBeUndefined();
    expect(await bodyOf('{"a":1}')).toEqual({ a: 1 });
  });

  it("which status says that nothing was done, and which leaves it open", () => {
    const all = Array.from({ length: 300 }, (_, i) => 300 + i);
    expect(all.filter(didNothing)).toEqual([425, 429, 503]);
    expect(all.filter(isBroken)).toEqual([408, ...all.filter((status) => status >= 500 && status !== 503)]);
    const retryable = all.filter((status) => APIError.from(status, undefined, new Headers()).retryable);
    expect(retryable).toEqual([408, 425, 429, ...all.filter((status) => status >= 500)]);
  });

  it("a job that ended badly", () => {
    const detail = {
      code: "password_required",
      message: "It has a password.",
      param: "open_password",
      retryable: true,
    };
    const failed = new JobFailedError(job("failed", { error: detail }) as never);
    expect(failed).toMatchObject({ ...detail, name: "JobFailedError", job: { id: "job_1" } });
    const bare = (status: string) => {
      const { message, code, param, retryable } = new JobFailedError(job(status) as never);
      return [message, code, param, retryable];
    };
    expect(bare("canceled")).toEqual([expect.stringMatching(/job_1.*canceled/), "job_canceled", undefined, false]);
    expect(bare("failed")).toEqual([expect.stringMatching(/job_1.*failed/), "unknown", undefined, false]);
    const nameless = new JobFailedError(job("failed", { error: { ...detail, param: null } }) as never);
    expect(nameless.param).toBeUndefined();
  });

  it.each([
    ["5", 5],
    [" 5 ", 5],
    ["1.25", 1.25],
    ["0", 0],
    ["5x", undefined],
    ["x5", undefined],
    ["1.x", undefined],
    ["", undefined],
    ["-1x", undefined],
  ])("Retry-After: %j is %j", (value, seconds) => {
    const headers = { get: (name: string) => (name === "retry-after" ? value : null) } as Headers;
    expect(retryAfterSeconds(headers)).toBe(seconds);
  });
  it("Retry-After as a date, by the clock of who answered, or by ours", () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.parse("2027-01-01T00:00:00Z"));
    const at = { "retry-after": "Fri, 01 Jan 2027 00:00:30 GMT" };
    expect(retryAfterSeconds(new Headers(at))).toBe(30);
    expect(retryAfterSeconds(new Headers({ ...at, date: "nonsense" }))).toBe(30);
    expect(retryAfterSeconds(new Headers({ ...at, date: "Fri, 01 Jan 2027 00:00:20 GMT" }))).toBe(10);
  });
});

describe("waiting", () => {
  const novitora = (fetch: FetchLike) => new Novitora({ apiKey: KEY, baseURL: HOME, fetch });
  const LIMITS = [35_000, 19_000, 60_000, 10_000, 85_000, 20_000];
  const waits = (sent: Sent[]) => sent.map(({ url }) => new URL(url).searchParams.get("wait"));

  it("asks the API to hold its answer, a second less than what is left, and never longer than 25", async () => {
    stopClock(LIMITS);
    const { fetch, sent } = answers(ok(job("succeeded")));
    await novitora(fetch).wait("job_1");
    await novitora(fetch).wait("job_1", { maxWait: 10_500 });
    await novitora(fetch).wait("job_1", { maxWait: 2_000 });
    await novitora(fetch).wait("job_1", { maxWait: 1_999 });
    await novitora(fetch).wait("job_1", { maxWait: 900_000 });
    expect(waits(sent)).toEqual(["25", "9", "1", null, "25"]);
    expect(sent.every(({ method }) => method === "GET")).toBe(true);
    // The answer may come ten seconds later than it was asked for. A job that nobody has read yet gets ten at least.
    expect(pauses().slice(0, 4)).toEqual([35_000, 10_500, 10_000, 10_000]);
  });

  it("the start is held as well, as long as there is time", async () => {
    stopClock(LIMITS);
    const { fetch, sent } = answers(ok(job("succeeded"), {}, 201));
    await novitora(fetch).run("convert", { file: "file_1", to: "pdf" });
    await novitora(fetch).run("convert", { file: "file_1", to: "pdf" }, { maxWait: 1_000 });
    await novitora(fetch).run("convert", { file: "file_1", to: "pdf" }, { maxWait: 900 });
    await novitora(fetch).start("convert", { file: "file_1", to: "pdf" });
    expect(waits(sent)).toEqual(["25", "1", null, null]);
    expect(pauses()[0]).toBe(85_000);
  });

  it("asks once a second at most, and later when the API says so", async () => {
    stopClock(LIMITS);
    const running = (headers = {}) => ok(job("running"), headers);
    const slow = () => {
      clock += 400;
      return running();
    };
    const { fetch } = answers(running(), slow, running({ "retry-after": "7" }), ok(job("succeeded")));
    await novitora(fetch).wait("job_1");
    expect(pauses().filter((ms) => !LIMITS.includes(ms))).toEqual([1_000, 600, 7_000]);
  });

  it("does not sleep longer than the caller's time, and gives the job as it is then", async () => {
    stopClock(LIMITS);
    const { fetch, sent } = answers(() => {
      clock += 500;
      return ok(job("running"), { "retry-after": "50" });
    });
    const updates: string[] = [];
    const last = await novitora(fetch).wait("job_1", { maxWait: 20_000, onUpdate: ({ id }) => updates.push(id) });
    expect(last.status).toBe("running");
    expect(clock).toBe(21_000);
    expect(sent).toHaveLength(1);
    expect(updates).toEqual(["job_1"]);
  });

  it("a job that has ended is given back without a call", async () => {
    const { fetch, sent } = answers(ok());
    const done = job("succeeded");
    expect(await novitora(fetch).wait(done as never)).toBe(done);
    expect(sent).toHaveLength(0);
  });

  it("a pause of two minutes is waited out for a job that runs, one of six goes to the caller", async () => {
    stopClock(LIMITS);
    const busy = (seconds: string) => no(429, failure("daily_limit", true), { "retry-after": seconds });
    const one = answers(ok(job("running")), busy("120"), ok(job("succeeded")));
    expect((await novitora(one.fetch).wait("job_1")).status).toBe("succeeded");
    expect(pauses()).toContain(120_000);
    const two = answers(ok(job("running")), busy("360"), ok(job("succeeded")));
    const error = await caught(novitora(two.fetch).wait("job_1"));
    expect(error).toBeInstanceOf(RateLimitError);
    expect(error.job).toMatchObject({ id: "job_1" });
  });

  it("a break within the caller's time gives the job as it was last read", async () => {
    stopClock(LIMITS);
    const { fetch } = answers(ok(job("running")), () => {
      clock += 500;
      return no(503, failure("x", true), { "retry-after": "50" });
    });
    expect((await novitora(fetch).wait("job_1", { maxWait: 20_000 })).status).toBe("running");
    expect(clock).toBe(21_000);
  });

  it("a job that was never read is an error when the time is over, and names the job", async () => {
    stopClock(LIMITS);
    const { fetch } = answers(new Error("gone"));
    const error = await caught(novitora(fetch).wait("job_1", { maxWait: 2_000 }));
    expect(error).toBeInstanceOf(APIConnectionError);
    expect(error.job).toEqual({ id: "job_1" });
  });

  it("an answer of the API that says no does not end the held answers, a broken connection does", async () => {
    stopClock(LIMITS);
    const running = ok(job("running"));
    const one = answers(running, no(503, failure("x", true)), running, new Error("gone"), ok(job("succeeded")));
    await novitora(one.fetch).wait("job_1");
    expect(waits(one.sent)).toEqual(["25", "25", "25", "25", null]);
  });

  it("without repeats the first break is the end", async () => {
    stopClock(LIMITS);
    const { fetch, sent } = answers(ok(job("running")), new Error("gone"));
    const error = await caught(novitora(fetch).wait("job_1", { retries: false }));
    expect(error).toBeInstanceOf(APIConnectionError);
    expect(sent).toHaveLength(2);
  });

  it.each([-1, Number.NaN, "5"])("%j is no time to wait", async (maxWait) => {
    const { fetch, sent } = answers(ok());
    const error = await caught(novitora(fetch).wait("job_1", { maxWait: maxWait as number }));
    expect(error.message).toContain("maxWait");
    expect(sent).toHaveLength(0);
  });

  it("the same for a batch, by its id or as it is", async () => {
    stopClock(LIMITS);
    const { fetch, sent } = answers(ok(batch("finished")));
    const { batches } = novitora(fetch);
    await batches.wait("batch_1");
    await batches.wait(batch("running") as never);
    expect(sent.map(({ url }) => url)).toEqual(Array(2).fill(`${HOME}/v1/batches/batch_1?wait=25`));
    const broken = answers(no(404));
    expect((await caught(novitora(broken.fetch).batches.wait(batch("running") as never))).batch).toMatchObject({
      id: "batch_1",
    });
  });
});

describe("calls by hand", () => {
  const novitora = (fetch: FetchLike) => new Novitora({ apiKey: KEY, baseURL: HOME, fetch });
  it("the path begins with one /", async () => {
    const { fetch, sent } = answers(ok());
    for (const path of ["v1/jobs", "//evil.test/v1/jobs", "https://evil.test/", "v1/jobs/"])
      expect((await caught(() => novitora(fetch).request("GET", path))).message).toContain("begin with /");
    await novitora(fetch).request("get", "/v1/new", { query: { a: 1 } });
    await novitora(fetch).request("post", "/v1/new", { json: { a: 1 } }, { idempotencyKey: "order-7" });
    await novitora(fetch).request("POST", "/v1/new/");
    expect(sent.map(({ method, url }) => `${method} ${url}`)).toEqual([
      `GET ${HOME}/v1/new?a=1`,
      `POST ${HOME}/v1/new`,
      `POST ${HOME}/v1/new/`,
    ]);
    expect(sent.map(({ headers }) => headers["idempotency-key"])).toEqual([undefined, "order-7", undefined]);
  });

  it("is sent again only where that is safe", async () => {
    const triesOf = async (method: string, options: RequestOptions = {}) => {
      stopClock();
      const { fetch, sent } = answers(new Error("gone"), ok());
      await novitora(fetch)
        .request(method, "/v1/new", {}, options)
        .catch(() => {});
      return sent.length;
    };
    expect(await triesOf("get")).toBe(2);
    expect(await triesOf("PUT")).toBe(2);
    expect(await triesOf("delete")).toBe(2);
    expect(await triesOf("POST")).toBe(1);
    expect(await triesOf("PATCH")).toBe(1);
    expect(await triesOf("POST", { idempotencyKey: "order-7" })).toBe(2);
  });

  it.each([null, undefined, "text", 5])("%j is no input", async (input) => {
    const { fetch, sent } = answers(ok(job("succeeded")));
    expect(await caught(() => novitora(fetch).run("convert", input as never))).toBeInstanceOf(NovitoraError);
    expect(await caught(() => novitora(fetch).batches.start("convert", input as never))).toBeInstanceOf(NovitoraError);
    expect((await caught(() => novitora(fetch).batches.start("convert", [] as never))).message).toContain("`files`");
    expect(sent).toHaveLength(0);
  });
});

describe("files", () => {
  it.each(["https://a.test/x", "HTTP://a.test/x", "data:;base64,AA", "file_Ab1", "job_9"])(
    "%s is a link or an id",
    (text) => {
      expect(referenceOf(text, "file")).toBe(text);
    },
  );
  it.each(["see https://a.test", "file_a b", "a.pdf", "file_", "/etc/passwd", "my file_1"])(
    "%s is neither",
    async (text) => {
      const error = await caught(() => referenceOf(text, "files[2]"));
      expect(error.message).toContain("`files[2]`");
      expect(error.message).not.toContain(text);
    },
  );
  it("a job or a file as the API gave it is its id, and nothing else is", () => {
    expect(referenceOf({ id: "job_Ab12" }, "file")).toBe("job_Ab12");
    for (const other of [{ id: "job_a b" }, { id: "x job_1" }, { id: 5 }, {}, null, 5, undefined])
      expect(referenceOf(other, "file")).toBeUndefined();
    expect(referenceOf(Object.assign(new Blob(["x"]), { id: "job_1" }), "file")).toBeUndefined();
  });

  it("the name of a file is its last part, or `file`", async () => {
    const nameOf = async (value: unknown) => (await openFile(value, "file")).name;
    const blob = async () => new Blob(["x"]);
    expect(await nameOf(new File(["x"], "a/b\\c.pdf"))).toBe("c.pdf");
    expect(await nameOf(new File(["x"], ""))).toBe("file");
    expect(await nameOf(new File(["x"], "a/"))).toBe("file");
    expect(await nameOf(new Blob(["x"]))).toBe("file");
    expect(await nameOf(Object.assign(new Blob(["x"]), { name: 5 }))).toBe("file");
    expect(await nameOf(new Uint8Array(2))).toBe("file");
    expect(await nameOf(new ArrayBuffer(2))).toBe("file");
    expect(await nameOf({ name: "x/y.docx", blob })).toBe("y.docx");
    expect(await nameOf({ name: "", blob })).toBe("file");
    expect(await nameOf({ name: 5, blob })).toBe("file");
    for (const none of [null, undefined, 5, "text", {}])
      expect(await caught(nameOf(none))).toBeInstanceOf(NovitoraError);
  });

  it("a Response is a file when it went well", async () => {
    const from = (url: string, status = 200) =>
      Object.defineProperty(new Response("bytes", { status }), "url", { value: url });
    const { blob, name } = await openFile(from("https://a.test/d/my%20file.pdf?x=/y"), "file");
    expect([name, await (blob as Blob).text()]).toEqual(["my file.pdf", "bytes"]);
    expect((await openFile(new Response("bytes"), "file")).name).toBe("file");
    const error = await caught(openFile(from("https://a.test/x", 404), "files[1]"));
    expect(error.message).toMatch(/files\[1\].*404/);
  });

  it("a form says what each file is, and lets no name break out of it", async () => {
    const typed = async (type: string) => {
      const form = await formOf([
        ["to", "pdf"],
        ['a"b', { blob: new Blob(["bytes"], { type }), name: 'x"\r\n.pdf' }],
      ]);
      return { type: form.type, text: await form.text() };
    };
    const { type, text } = await typed("image/svg+xml");
    const boundary = type.replace("multipart/form-data; boundary=", "");
    expect(text).toBe(
      `--${boundary}\r\nContent-Disposition: form-data; name="to"\r\n\r\npdf\r\n` +
        `--${boundary}\r\nContent-Disposition: form-data; name="a%22b"; filename="x%22%0D%0A.pdf"\r\n` +
        `Content-Type: image/svg+xml\r\n\r\nbytes\r\n--${boundary}--\r\n`,
    );
    for (const odd of ["", "x", "a b/c", "text/plain;charset=utf-8", "text/plain; x"])
      expect((await typed(odd)).text).toContain("Content-Type: application/octet-stream\r\n");
    for (const good of ["application/vnd.ms-excel", "a/b", "image/png"])
      expect((await typed(good)).text).toContain(`Content-Type: ${good}\r\n`);
  });

  it("four at a time, in their order, and who is stopped while waiting makes no room", async () => {
    const limit = uploadLimiter();
    const began: number[] = [];
    const ends: (() => void)[] = [];
    const work = (n: number) => () =>
      new Promise<number>((resolve) => {
        began.push(n);
        ends[n] = () => resolve(n);
      });
    const stop = new AbortController();
    const removed = vi.spyOn(stop.signal, "removeEventListener");
    const all = [0, 1, 2, 3].map((n) => limit(work(n)));
    const fifth = limit(work(4), stop.signal);
    const sixth = limit(work(5));
    const seventh = limit(work(6), new AbortController().signal);
    await Promise.resolve();
    expect(began).toEqual([0, 1, 2, 3]);
    stop.abort();
    await expect(fifth).rejects.toBeInstanceOf(AbortError);
    await expect(limit(work(9), stop.signal)).rejects.toBeInstanceOf(AbortError);
    ends[0]?.();
    await all[0];
    await vi.waitFor(() => expect(began).toEqual([0, 1, 2, 3, 5]));
    for (const n of [1, 2, 3, 5]) ends[n]?.();
    await vi.waitFor(() => expect(began).toEqual([0, 1, 2, 3, 5, 6]));
    ends[6]?.();
    expect(await Promise.all([...all, sixth, seventh])).toEqual([0, 1, 2, 3, 5, 6]);
    expect(removed).not.toHaveBeenCalled();
  });

  /** An upload in parts, with a server that counts them. */
  const inParts = (put: (n: number) => Response, blob = new Blob([new Uint8Array(20 * 1024 * 1024 + 1)])) => {
    const rounds: number[] = [];
    let puts = 0;
    const { fetch, sent } = answers((one) => {
      if (one.method === "PUT") return put(puts++);
      if (one.method === "GET") return ok({ id: "file_1", status: "ready" });
      rounds.push(puts);
      const part = (number: number, received: boolean) => ({
        number,
        offset: number === 1 ? 0 : 20 * 1024 * 1024,
        size: number === 1 ? 20 * 1024 * 1024 : 1,
        url: `https://up.test/${rounds.length}/${number}`,
        received,
      });
      return ok({ id: "file_1", upload: { parts: [part(1, puts > 0), part(2, false)], headers: { "x-part": "1" } } });
    });
    const novitora = new Novitora({ apiKey: KEY, baseURL: HOME, fetch });
    return { sent, rounds, sending: () => novitora.files.upload(blob, { idempotencyKey: "order-7", retries: false }) };
  };
  it("a file of 20 MiB goes in one request, a byte more in parts", async () => {
    const { fetch, sent } = answers(ok({ id: "file_1" }));
    const novitora = new Novitora({ apiKey: KEY, baseURL: HOME, fetch });
    await novitora.files.upload(new Blob([new Uint8Array(20 * 1024 * 1024)]), { idempotencyKey: "order-7" });
    expect(sent.map(({ method, url }) => `${method} ${url}`)).toEqual([`POST ${HOME}/v1/files`]);
    expect(sent[0]?.headers).toMatchObject({ "idempotency-key": "order-7" });
    expect(sent[0]?.headers["content-type"]).toMatch(/^multipart\/form-data; boundary=novitora-/);
    await expect(new Response(sent[0]?.body as Blob).text()).resolves.toContain('name="file"; filename="file"');

    const big = inParts(() => ok());
    expect(await big.sending()).toMatchObject({ status: "ready" });
    expect(big.sent.map(({ method, url }) => `${method} ${url}`)).toEqual([
      `POST ${HOME}/v1/files/start-upload`,
      "PUT https://up.test/1/1",
      "PUT https://up.test/1/2",
      `GET ${HOME}/v1/files/file_1`,
    ]);
    expect(big.sent.slice(1, 3).map(({ body }) => (body as Blob).size)).toEqual([20 * 1024 * 1024, 1]);
    for (const part of big.sent.slice(1, 3)) {
      expect(part.headers).toMatchObject({ "x-part": "1" });
      expect(part.headers).not.toHaveProperty("authorization");
    }
    expect(JSON.parse(String(big.sent[0]?.body))).toEqual({ name: "file", size: 20 * 1024 * 1024 + 1 });
  });

  it("addresses that ran out are asked for again, with the same key, five times at most", async () => {
    const twice = inParts((n) => (n === 1 ? no(404) : ok()));
    await twice.sending();
    const starts = twice.sent.filter(({ method }) => method === "POST");
    expect(starts.map(({ headers }) => headers["idempotency-key"])).toEqual(["order-7", "order-7"]);
    expect(twice.sent.filter(({ method }) => method === "PUT").map(({ url }) => url.slice(16))).toEqual([
      "1/1",
      "1/2",
      "2/2",
    ]);
    const never = inParts(() => no(404));
    expect((await caught(never.sending())).message).toContain("again and again");
    expect(never.rounds).toHaveLength(5);
  });

  it("a part that is refused for another reason ends the upload with that reason", async () => {
    const refused = inParts((n) => (n === 0 ? no(403) : ok()));
    const error = await caught(refused.sending());
    expect(error).toBeInstanceOf(PermissionDeniedError);
    expect(error.idempotencyKey).toBe("order-7");
    expect(refused.rounds).toHaveLength(1);
    expect(refused.sent.some(({ method }) => method === "GET")).toBe(false);
  });

  it("the options of a start travel in the form as they are meant", async () => {
    const { fetch, sent } = answers(ok(job("succeeded"), {}, 201));
    const novitora = new Novitora({ apiKey: KEY, baseURL: HOME, fetch });
    const options = {
      to: "pdf",
      pages: [1, 2],
      page: { size: "A4" },
      subtitles: null,
      dpi: 0,
      grey: false,
      x: undefined,
    };
    await novitora.start("convert", { file: new Blob(["b"]), ...options } as never);
    const form = await new Response(sent[0]?.body as Blob, {
      headers: { "content-type": sent[0]?.headers["content-type"] as string },
    }).formData();
    expect(Object.fromEntries([...form].filter(([name]) => name !== "file"))).toEqual({
      to: "pdf",
      pages: "[1,2]",
      page: '{"size":"A4"}',
      dpi: "0",
      grey: "false",
    });
  });

  it("files beside links are sent first, and stand in their places", async () => {
    let made = 0;
    const { fetch, sent } = answers((one) =>
      one.url.endsWith("/files") ? ok({ id: `file_${++made}` }) : ok(job("succeeded"), {}, 201),
    );
    const novitora = new Novitora({ apiKey: KEY, baseURL: HOME, fetch });
    const files = ["https://a.test/1.pdf", new Blob(["b"]), { id: "job_3" }];
    await novitora.start("merge-pdf", { files, subtitles: "file_9" } as never, { idempotencyKey: "order-7" });
    expect(JSON.parse(String(sent.at(-1)?.body))).toEqual({
      files: ["https://a.test/1.pdf", "file_1", "job_3"],
      subtitles: "file_9",
    });
    expect(sent[0]?.headers["idempotency-key"]).toBe(await uploadKey("order-7", "files", 1));
    const text = await caught(novitora.start("add-subtitles", { file: "file_1", subtitles: "a.srt" } as never));
    expect(text.message).toContain("`subtitles`");
    const odd = await caught(novitora.start("merge-pdf", { files: [{}] } as never));
    expect(odd.message).toContain("`files[0]` is no file");
  });

  it("a batch takes a thousand, and says which one is no job", async () => {
    const { fetch, sent } = answers(ok(batch("running"), {}, 201));
    const { batches } = new Novitora({ apiKey: KEY, baseURL: HOME, fetch });
    const empty = new Blob([]);
    await batches.start("convert", { files: Array(1000).fill(empty), to: "pdf" } as never);
    const { files } = JSON.parse(String(sent[0]?.body));
    expect(files).toHaveLength(1000);
    expect(new Set(files)).toEqual(new Set(["data:application/octet-stream;base64,"]));
    const more = await caught(batches.start("convert", { files: Array(1001).fill(empty), to: "pdf" } as never));
    expect(more.message).toContain("1001");
    for (const none of [null, 5, "text", [], empty])
      expect((await caught(batches.start("convert", { jobs: [{ file: "file_1" }, none] } as never))).message).toContain(
        "`jobs[1]`",
      );
    expect(sent).toHaveLength(1);
    await batches.start("convert", { jobs: "file_1", to: "pdf" } as never);
    await batches.start("convert", { files: ["file_1"], to: "pdf" } as never);
    expect(sent.slice(1).map(({ body }) => JSON.parse(String(body)))).toEqual([
      { to: "pdf", jobs: "file_1" },
      { files: ["file_1"], to: "pdf" },
    ]);
  });

  it("only what the API refuses is told with the place of the file", async () => {
    const refused = async (status: number) => {
      const { fetch } = answers(no(status, failure("bad")));
      const { batches } = new Novitora({ apiKey: KEY, baseURL: HOME, fetch, retries: false });
      return caught(batches.start("convert", { files: ["file_1", new File(["x"], "b.pdf")], to: "pdf" } as never));
    };
    expect(await refused(400)).toMatchObject({ message: "files[1] (b.pdf): about bad", param: "files[1]" });
    expect(await refused(403)).toMatchObject({ message: "about bad", param: undefined });
  });
});
