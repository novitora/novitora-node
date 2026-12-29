// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).

// The exact edges of what comes to us: a result, its name, the connection it comes through, and a call to a webhook.
import { execFileSync } from "node:child_process";
import { createHash, createHmac, generateKeyPairSync, sign } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as createSecure } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AbortError,
  APIConnectionError,
  Novitora,
  NovitoraError,
  PermissionDeniedError,
  save,
  verifyWebhook,
  WebhookVerificationError,
} from "../src/node.js";
import type { FetchLike } from "../src/runtime.js";
import { batch, failure, job, serve } from "./server.js";

const HOME = "https://api.test";
interface Sent {
  url: string;
  method: string;
  headers: Record<string, string>;
}
type Reply = Response | Error | ((sent: Sent) => Response);

/** A client that gets these answers, one after the other. The last one stays. */
const setup = (...replies: Reply[]) => {
  const sent: Sent[] = [];
  const fetch: FetchLike = async (url, { method, headers }) => {
    sent.push({ url, method, headers });
    const reply = replies[Math.min(sent.length, replies.length) - 1] as Reply;
    if (reply instanceof Error) throw reply;
    return typeof reply === "function" ? reply({ url, method, headers }) : reply;
  };
  return { sent, novitora: new Novitora({ apiKey: "nvt_live_eu_x", baseURL: HOME, fetch }) };
};
const caught = async (work: Promise<unknown> | (() => unknown)): Promise<NovitoraError & Record<string, unknown>> => {
  try {
    await (typeof work === "function" ? work() : work);
  } catch (error) {
    return error as NovitoraError & Record<string, unknown>;
  }
  throw new Error("nothing went wrong");
};

/** The pauses between tries, which take no time here. The minute of silence is a real one. */
let pauses: number[] = [];
beforeEach(() => {
  pauses = [];
  vi.stubEnv("NOVITORA_BASE_URL", undefined);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});
const hurry = () => {
  const real = globalThis.setTimeout;
  vi.spyOn(Math, "random").mockReturnValue(0);
  vi.stubGlobal("setTimeout", ((run: () => void, ms = 0) => {
    if (ms < 60_000) pauses.push(ms);
    return real(run, ms < 60_000 ? 0 : ms);
  }) as typeof setTimeout);
};

/** A body that comes in these pieces, and then ends or breaks. */
const body = (pieces: (string | Uint8Array)[], breaks = false) => {
  const all = pieces.map((piece) => (typeof piece === "string" ? new TextEncoder().encode(piece) : piece)).values();
  return new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        const { value, done } = all.next();
        if (!done) controller.enqueue(value);
        else if (breaks) controller.error(new Error("cut"));
        else controller.close();
      },
    },
    { highWaterMark: 0 },
  );
};
const file = (more: object = {}) => ({
  id: "file_1",
  name: "a.pdf",
  size: 10,
  label: null,
  url: `${HOME}/d/a`,
  ...more,
});
const done = (more: object = {}) =>
  job("succeeded", { outputs: [file()], output_count: 1, download_url: "https://files.test/a", ...more });

describe("where the bytes of a result are", () => {
  const placesOf = async (source: unknown, first?: object) => {
    const { novitora, sent } = setup(
      ...(first ? [new Response(JSON.stringify(first))] : []),
      () => new Response("0123456789", { headers: { "content-type": "application/pdf" } }),
    );
    const result = await novitora.download(source as string);
    return { calls: sent.map(({ method, url }) => `${method} ${url}`), sent, result };
  };
  it.each([
    ["job_1", done(), [`GET ${HOME}/v1/jobs/job_1`, "GET https://files.test/a"]],
    [
      "batch_1",
      batch("finished", { download_url: "https://files.test/z" }),
      [`GET ${HOME}/v1/batches/batch_1`, "GET https://files.test/z"],
    ],
    ["file_1", file({ url: "https://files.test/f" }), [`GET ${HOME}/v1/files/file_1`, "GET https://files.test/f"]],
    ["my_job_1", file({ url: "https://files.test/f" }), [`GET ${HOME}/v1/files/my_job_1`, "GET https://files.test/f"]],
  ] as [string, object, string[]][])("%s", async (id, thing, calls) => {
    const found = await placesOf(id, thing);
    expect(found.calls).toEqual(calls);
    expect(found.sent.at(-1)?.headers).not.toHaveProperty("authorization");
    expect(found.sent.at(-1)?.headers).toMatchObject({ "accept-encoding": "identity" });
    expect(found.sent.at(-1)?.headers).not.toHaveProperty("range");
    expect((await placesOf(thing)).calls).toEqual(calls.slice(1));
  });

  it("without a link the API itself, with the key", async () => {
    for (const [thing, path] of [
      [done({ download_url: null }), "/v1/jobs/job_1/content"],
      [batch("finished"), "/v1/batches/batch_1/content"],
      [file({ url: null }), "/v1/files/file_1/content"],
    ] as const) {
      const { calls, sent } = await placesOf(thing);
      expect(calls).toEqual([`GET ${HOME}${path}`]);
      expect(sent[0]?.headers).toHaveProperty("authorization");
    }
  });

  it("a job that found facts and made no file has nothing to fetch, one that failed is asked for", async () => {
    const { novitora, sent } = setup(new Response(JSON.stringify(failure("x")), { status: 409 }));
    const none = await caught(novitora.download(job("succeeded") as never));
    expect(none.message).toContain("made no file");
    expect(sent).toHaveLength(0);
    expect(await caught(novitora.download(job("failed") as never))).toMatchObject({ status: 409 });
    expect(sent).toHaveLength(1);
  });

  it("its name and size are those of the one file without a label", async () => {
    const extra = file({ name: "extra.txt", label: "text", size: 3 });
    const { result } = await placesOf(done({ outputs: [extra, file()], output_count: 2 }));
    expect([result.name, result.size, result.isZip]).toEqual(["a.pdf", 10, false]);
    const alone = await placesOf(file({ name: "b.pdf" }));
    expect([alone.result.name, alone.result.size]).toEqual(["b.pdf", 10]);
    const several = await placesOf(done({ outputs: [file(), file({ name: "b.pdf" })], output_count: 2 }));
    expect([several.result.name, several.result.size]).toEqual(["result", null]);
  });
});

describe("what a result is called", () => {
  const several = done({ outputs: [file(), file()], output_count: 2 });
  const named = async (headers: Record<string, string>, source: unknown = several) => {
    const { novitora } = setup(new Response("0123456789", { headers }));
    const { name, isZip, contentType } = await novitora.download(source as never);
    return { name, isZip, contentType };
  };
  it.each([
    ['attachment; filename="a b.zip"', "a b.zip"],
    ['attachment; filename = "a.zip"', "a.zip"],
    ["attachment; filename=plain.zip", "plain.zip"],
    ["attachment; filename =  spaced.zip ; x=1", "spaced.zip"],
    ["attachment; filename=\"x.zip\"; filename*=UTF-8''%D0%B6%20.zip", "ж .zip"],
    ["attachment; filename* = utf-8'' one.zip ; x=1", "one.zip"],
    ["attachment; filename=\"x.zip\"; filename*=UTF-8''%FF.zip", "x.zip"],
    ['attachment; filename="../../etc/passwd"', "passwd"],
    ['attachment; filename="C:\\\\dir\\\\a.zip"', "a.zip"],
    ['attachment; filename=".."', "result"],
    ['attachment; filename="."', "result"],
    ['attachment; filename="a/"', "result"],
    ['attachment; filename=""', "result"],
    ["attachment", "result"],
  ])("%s is %s", async (header, name) => {
    expect((await named({ "content-disposition": header })).name).toBe(name);
  });
  it("a ZIP without a name is result.zip", async () => {
    const zip = { "content-type": "Application/ZIP; x=1" };
    expect(await named(zip)).toEqual({ name: "result.zip", isZip: true, contentType: "Application/ZIP; x=1" });
    expect((await named({ ...zip, "content-disposition": 'x; filename=".."' })).name).toBe("result.zip");
    expect((await named({ "content-type": "x-application/zip" })).isZip).toBe(false);
    expect(await named(zip, done())).toMatchObject({ name: "a.pdf", isZip: false });
    expect((await named({}, file({ name: "a/../b.pdf" }))).name).toBe("b.pdf");
  });
  it("no header at all", async () => {
    const { novitora } = setup(new Response(body(["x"])));
    expect(await novitora.download(several as never)).toMatchObject({
      name: "result",
      contentType: null,
      isZip: false,
    });
  });
});

describe("a result as bytes, text or a blob", () => {
  it("whole, with its kind", async () => {
    const read = async (headers: Record<string, string> = { "content-type": "image/png" }) => {
      const { novitora } = setup(new Response(body(["01234", "56789"]), { headers }));
      return novitora.download(done() as never);
    };
    expect(await (await read()).text()).toBe("0123456789");
    expect(Buffer.from(await (await read()).bytes()).toString()).toBe("0123456789");
    const blob = await (await read()).blob();
    expect([blob.type, blob.size]).toEqual(["image/png", 10]);
    expect((await (await read({})).blob()).type).toBe("");
  });

  it("nothing is read before somebody asks for it", async () => {
    let asked = 0;
    const lazy = new ReadableStream<Uint8Array>({ pull: () => void asked++ }, { highWaterMark: 0 });
    const { novitora } = setup(new Response(lazy));
    const result = await novitora.download(done() as never);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(asked).toBe(0);
    const cancel = vi.spyOn(ReadableStreamDefaultReader.prototype, "cancel");
    await result.stream.cancel("enough");
    expect(cancel).toHaveBeenCalledWith("enough");
  });
});

describe("a result that breaks off", () => {
  const TEN = "0123456789";
  const rest = (from: number, more: { range?: string; tag?: string; text?: string } = {}) =>
    new Response(more.text ?? TEN.slice(from), {
      status: 206,
      headers: { etag: more.tag ?? '"1"', "content-range": more.range ?? `bytes ${from}-9/10` },
    });
  const cut = (text: string, headers: Record<string, string> = {}) =>
    new Response(body([text], true), { headers: { etag: '"1"', ...headers } });
  const read = async (source: unknown, ...replies: Reply[]) => {
    hurry();
    const { novitora, sent } = setup(...replies);
    const result = await novitora.download(source as never);
    const text = await result.text().then(
      (all) => all,
      (error) => error,
    );
    return { text, sent, error: text };
  };
  const several = done({ outputs: [file(), file()], output_count: 2 });

  it("goes on where it stopped, with the mark of the same file", async () => {
    const { text, sent } = await read(done(), cut("0123"), rest(4));
    expect(text).toBe(TEN);
    expect(sent[1]?.headers).toMatchObject({ range: "bytes=4-", "if-range": '"1"', "accept-encoding": "identity" });
    expect(pauses).toEqual([750]);
  });
  it("a server that sends all of it again: what is here already is left out", async () => {
    const again = () => new Response(body(["01", "23456", "789"]), { headers: { etag: '"1"' } });
    expect((await read(done(), cut("0123"), again)).text).toBe(TEN);
    expect((await read(done(), cut("0123"), cut("012"), again)).text).toBe(TEN);
    expect(
      (await read(several, cut("0123"), () => new Response(body(["01"]), { headers: { etag: '"1"' } }), again)).text,
    ).toBe(TEN);
  });
  it.each([
    ["another file", rest(4, { tag: '"2"' }), "changed while"],
    ["another part", rest(4, { range: "bytes 5-9/10" }), "another part"],
    ["a part in other words", rest(4, { range: "x bytes 4-9/10" }), "another part"],
    ["no word about the part", new Response("456789", { status: 206, headers: { etag: '"1"' } }), "another part"],
  ])("%s ends it", async (_, second, words) => {
    const { error } = await read(done(), cut("0123"), second);
    expect(error).toBeInstanceOf(NovitoraError);
    expect(String(error)).toContain(words);
  });
  it("only the whole length tells whether a rest is all of the rest", async () => {
    expect((await read(several, cut("0123"), rest(4))).text).toBe(TEN);
    const short = () => rest(4, { text: "45" });
    expect(String((await read(several, cut("0123"), short, short, short)).error)).not.toBe("012345");
    const unknown = await read(several, cut("0123"), rest(4, { range: "bytes 4-9/*" }));
    expect(String(unknown.error)).toContain("does not say how much");
  });
  it.each([
    ["a weak mark", { etag: 'W/"1"' }],
    ["no mark", { etag: "" }],
    ["packed bytes", { "content-encoding": "gzip" }],
  ])("with %s nobody can go on, and it says why it ended", async (_, headers) => {
    const { error, sent } = await read(done(), cut("0123", headers as Record<string, string>), rest(4));
    expect(error).toBeInstanceOf(APIConnectionError);
    expect((error as unknown as Error).cause).toMatchObject({ message: "cut" });
    expect(sent).toHaveLength(1);
  });
  it("identity is not packed, so its length counts", async () => {
    const { error } = await read(
      several,
      new Response("0123", { headers: { "content-encoding": "Identity", "content-length": "9" } }),
    );
    expect(error).toBeInstanceOf(APIConnectionError);
  });
  it("three tries in all, more once it got on by 64 KiB, and none where the API says no", async () => {
    const never = await read(done(), cut("0"), new Error("gone"));
    expect(never.sent).toHaveLength(3);
    expect(never.error).toBeInstanceOf(APIConnectionError);
    const refused = await read(done(), cut("0"), new Response("{}", { status: 403 }));
    expect(refused.sent).toHaveLength(2);
    expect(refused.error).toBeInstanceOf(PermissionDeniedError);
    const later = await read(done(), cut("0"), new Response("{}", { status: 429, headers: { "retry-after": "61" } }));
    expect(later.sent).toHaveLength(2);
    expect(later.error).toMatchObject({ status: 429 });

    const piece = 64 * 1024;
    const sizes = (step: number) => {
      const whole = 5 * piece;
      const part = ({ headers }: Sent) => {
        const from = Number(/\d+/.exec(headers.range ?? "0")?.[0]);
        const bytes = new Uint8Array(Math.min(step, whole - from));
        const range = { etag: '"1"', "content-range": `bytes ${from}-${whole - 1}/${whole}` };
        return new Response(body([bytes], from + step < whole), { status: from ? 206 : 200, headers: range });
      };
      return read(done({ outputs: [file({ size: whole })] }), part);
    };
    expect((await sizes(piece)).text).toHaveLength(5 * piece);
    const slow = await sizes(piece - 1);
    expect(slow.error).toBeInstanceOf(APIConnectionError);
    expect(slow.sent).toHaveLength(3);
  });
  it("the caller stops it in a pause", async () => {
    const stop = new AbortController();
    const { novitora, sent } = setup(cut("0123"), rest(4));
    const result = await novitora.download(done() as never, { signal: stop.signal });
    const reading = caught(result.text());
    setTimeout(() => stop.abort(), 30);
    expect(await reading).toBeInstanceOf(AbortError);
    expect(sent).toHaveLength(1);
    const early = new AbortController();
    const second = await setup(cut("0"), rest(1)).novitora.download(done() as never, { signal: early.signal });
    early.abort();
    expect(await caught(second.text())).toBeInstanceOf(AbortError);
  });
  it("a minute of silence is a break, and no timer is left at the end", async () => {
    const all = new Map<unknown, () => void>();
    vi.stubGlobal("setTimeout", ((run: () => void, ms: number) => {
      const id = {};
      if (ms === 60_000) all.set(id, run);
      else queueMicrotask(run);
      return id;
    }) as unknown as typeof setTimeout);
    vi.stubGlobal("clearTimeout", (id: unknown) => all.delete(id));
    const silent = new Response(new ReadableStream({ start: (it) => it.enqueue(new TextEncoder().encode("0123")) }), {
      headers: { etag: '"1"' },
    });
    const { novitora, sent } = setup(silent, rest(4));
    const { stream } = await novitora.download(done() as never);
    const reader = stream.getReader();
    expect((await reader.read()).value).toHaveLength(4);
    const next = reader.read();
    await vi.waitFor(() => expect(all.size).toBe(1), { interval: 1 }).catch(() => {});
    for (const ring of all.values()) ring();
    expect(Buffer.from((await next).value as Uint8Array).toString()).toBe("456789");
    expect(sent).toHaveLength(2);
    expect((await reader.read()).done).toBe(true);
    expect(all.size).toBe(0);
  });
  it.each([
    ["fewer bytes than the file has", new Response("0123", { headers: { "content-length": "4" } }), "4 bytes came"],
    ["more bytes than the file has", new Response(body([`${TEN}x`])), "more than its 10 bytes"],
  ])("%s are not the result", async (_, first, words) => {
    hurry();
    const { novitora, sent } = setup(first);
    const error = await caught(async () => (await novitora.download(done() as never)).text());
    expect(error.message).toContain(words);
    expect(sent).toHaveLength(1);
  });
  it("a web page is no ZIP, and may be a file that is one", async () => {
    const page = (type: string) => () => new Response(TEN, { headers: { "content-type": type } });
    const get = async (type: string, source: unknown) =>
      (await setup(page(type)).novitora.download(source as never)).text();
    expect((await caught(get("Text/HTML; charset=utf-8", several))).message).toContain("web page");
    expect(await get("x-text/html", several)).toBe(TEN);
    expect(await get("text/html", done())).toBe(TEN);
  });
});

describe("saving", () => {
  let folder: string;
  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), "novitora-edges-"));
  });
  afterEach(() => rm(folder, { recursive: true, force: true }));
  const result = (headers: Record<string, string> = {}, source: unknown = done()) =>
    setup(new Response("0123456789", { headers })).novitora.download(source as never);

  it("a path is a folder when it ends with / or is one", async () => {
    expect(await save(result(), `${folder}/new/`)).toBe(join(folder, "new", "a.pdf"));
    expect(await save(result(), folder)).toBe(join(folder, "a.pdf"));
    expect(await save(result(), join(folder, "b.pdf"))).toBe(join(folder, "b.pdf"));
    expect(await readFile(join(folder, "b.pdf"), "utf8")).toBe("0123456789");
    expect((await readdir(folder)).sort()).toEqual(["a.pdf", "b.pdf", "new"]);
  });
  it("a ZIP needs a name that ends as one", async () => {
    const empty = Buffer.concat([Buffer.from("PK\u0005\u0006"), Buffer.alloc(18)]);
    const zip = () =>
      setup(new Response(empty, { headers: { "content-type": "application/zip" } })).novitora.download(
        done({ outputs: [], output_count: 2 }) as never,
      );
    for (const name of ["a.pdf", "a.zip.pdf", "zip"])
      expect((await caught(save(zip(), join(folder, name)))).message).toContain("End the path with .zip");
    expect(await save(zip(), join(folder, "a.ZIP"))).toBe(join(folder, "a.ZIP"));
    expect(await readdir(folder)).toEqual(["a.ZIP"]);
  });
  it("what is in the way stays, and nothing is left behind", async () => {
    await mkdir(join(folder, "a.pdf"));
    expect((await caught(save(result(), `${folder}/`))).message).toContain("is not a file");
    await writeFile(join(folder, "b.pdf"), "old");
    const broken = setup(new Response(body(["0123"], true))).novitora.download(done() as never, { retries: false });
    expect(await caught(save(broken, join(folder, "b.pdf")))).toBeInstanceOf(APIConnectionError);
    expect(await readFile(join(folder, "b.pdf"), "utf8")).toBe("old");
    expect((await readdir(folder)).sort()).toEqual(["a.pdf", "b.pdf"]);
  });
});

describe("a connection of Node.js", () => {
  let close: (() => Promise<void>) | undefined;
  afterEach(() => close?.());
  const connect = async (answer: Parameters<typeof serve>[0]) => {
    const server = await serve(answer);
    close = server.close;
    return { ...server, novitora: new Novitora({ apiKey: "nvt_live_eu_x", baseURL: server.url, retries: false }) };
  };

  it("sends the length of what it sends, and uses one connection again", async () => {
    const ports = new Set<number | undefined>();
    const { novitora, seen } = await connect((_, response) => {
      ports.add(response.socket?.remotePort);
      response.setHeader("x-two", ["a", "b"]);
      response.end('{"ж":1}');
    });
    expect(await novitora.request("GET", "/v1/a")).toEqual({ ж: 1 });
    await novitora.request("POST", "/v1/a", { json: { a: "ж" } });
    await novitora.request("GET", "/v1/a");
    expect(seen.map(({ headers }) => headers["content-length"])).toEqual([undefined, "10", undefined]);
    expect(seen[1]?.body.toString()).toBe('{"a":"ж"}');
    expect(ports.size).toBe(1);
  });

  it.each([204, 205, 304])("%i has no body, and the connection can be used again", async (status) => {
    const { runtime } = await import("../src/runtime.js");
    const ports = new Set<number | undefined>();
    const { url } = await connect((_, response) => {
      ports.add(response.socket?.remotePort);
      response.writeHead(status).end();
    });
    for (let i = 0; i < 3; i++) {
      const answer = await runtime.fetch?.(url, { method: "GET", headers: {}, redirect: "manual" });
      expect([answer?.status, answer?.body]).toEqual([status, null]);
    }
    expect(ports.size).toBe(1);
  });

  it("all headers and the words of the status arrive, and HEAD has no body", async () => {
    const { runtime } = await import("../src/runtime.js");
    const { url } = await connect((_, response) => {
      response.writeHead(201, "Made", { "x-two": ["a", "b"], "x-one": "1" }).end("text");
    });
    const get = await runtime.fetch?.(url, { method: "GET", headers: {}, redirect: "manual" });
    expect([get?.statusText, get?.headers.get("x-two"), get?.headers.get("x-one")]).toEqual(["Made", "a, b", "1"]);
    expect(await get?.text()).toBe("text");
    expect((await runtime.fetch?.(url, { method: "HEAD", headers: {}, redirect: "manual" }))?.body).toBeNull();
  });

  it("a file that cannot be read ends the request with the reason", async () => {
    const { url } = await connect((_, response) => response.end("{}"));
    const { runtime } = await import("../src/runtime.js");
    const broken = { size: 100, stream: () => body(["0123"], true) } as unknown as Blob;
    await expect(
      runtime.fetch?.(url, { method: "POST", headers: {}, body: broken, redirect: "manual" }),
    ).rejects.toThrow("cut");
  });

  it("when the connection breaks, the file is let go", async () => {
    const { url } = await connect(() => {});
    const { runtime } = await import("../src/runtime.js");
    let isLetGo = false;
    const endless = new ReadableStream<Uint8Array>({
      pull: (controller) => controller.enqueue(new Uint8Array(1024)),
      cancel: () => {
        isLetGo = true;
      },
    });
    const stop = new AbortController();
    const file = { size: 2 ** 40, stream: () => endless } as unknown as Blob;
    const sending = runtime.fetch?.(url, {
      method: "POST",
      headers: {},
      body: file,
      signal: stop.signal,
      redirect: "manual",
    });
    setTimeout(() => stop.abort(), 30);
    await expect(sending).rejects.toThrow();
    await vi.waitFor(() => expect(isLetGo).toBe(true));
  });
});

describe("a certificate that only the system knows", () => {
  let folder: string;
  let server: ReturnType<typeof createSecure>;
  let url: string;
  let authority: string;
  beforeAll(async () => {
    folder = await mkdtemp(join(tmpdir(), "novitora-edges-"));
    const openssl = (...args: string[]) => execFileSync("openssl", args, { cwd: folder, stdio: "pipe" });
    const names = ["-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1"];
    openssl(
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "2",
      "-subj",
      "/CN=localhost",
      ...names,
      "-keyout",
      "key",
      "-out",
      "cert",
    );
    authority = await readFile(join(folder, "cert"), "utf8");
    server = createSecure({ key: await readFile(join(folder, "key")), cert: authority }, (_, response) =>
      response.end("{}"),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    url = `https://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    server.closeAllConnections();
    server.close();
    await rm(folder, { recursive: true, force: true });
    vi.doUnmock("node:tls");
    vi.resetModules();
  });
  /** The library anew, on a system that knows these certificates. */
  const on = async (known: ((kind: string) => string[]) | undefined) => {
    const asked: string[] = [];
    vi.resetModules();
    vi.doMock("node:tls", async (original) => ({
      ...(await original<typeof import("node:tls")>()),
      getCACertificates:
        known &&
        ((kind: string) => {
          asked.push(kind);
          return known(kind);
        }),
    }));
    const { nodeFetch } = await import("../src/node-fetch.js");
    const get = () => nodeFetch(url, { method: "GET", headers: {}, redirect: "manual" });
    return { asked, get };
  };

  it("is found there, and looked for once", async () => {
    const { asked, get } = await on((kind) => (kind === "system" ? [authority] : []));
    expect((await get())?.status).toBe(200);
    expect((await get())?.status).toBe(200);
    expect(asked).toEqual(["default", "system"]);
  });
  it("is refused when the system does not know it either, and in a Node.js that cannot ask", async () => {
    const { asked, get } = await on(() => []);
    await expect(get()).rejects.toMatchObject({ code: "DEPTH_ZERO_SELF_SIGNED_CERT" });
    await expect(get()).rejects.toMatchObject({ code: "DEPTH_ZERO_SELF_SIGNED_CERT" });
    expect(asked).toEqual(["default", "system"]);
    await expect((await on(undefined)).get()).rejects.toMatchObject({ code: "DEPTH_ZERO_SELF_SIGNED_CERT" });
  });
  it("another fault of the connection asks for no certificates", async () => {
    const { asked } = await on(() => [authority]);
    const { nodeFetch } = await import("../src/node-fetch.js");
    const gone = nodeFetch("https://127.0.0.1:1", { method: "GET", headers: {}, redirect: "manual" });
    await expect(gone).rejects.toMatchObject({ code: "ECONNREFUSED" });
    expect(asked).toEqual([]);
  });
});

describe("a call to a webhook", () => {
  const NOW = 1_798_000_000;
  const TEXT = '{"id":"evt_1","type":"job.succeeded","data":{"id":"job_1"}}';
  const secretOf = (text: string) => `whsec_${Buffer.from(text).toString("base64")}`;
  const SECRET = secretOf("a secret of one webhook");
  const pair = generateKeyPairSync("ed25519");
  const PUBLIC = `whpk_${pair.publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64")}`;
  const v1 = (secret: string, text: string | Uint8Array = TEXT, time: string | number = NOW) =>
    `v1,${createHmac("sha256", Buffer.from(secret.slice(6), "base64"))
      .update(`evt_1.${time}.`)
      .update(text)
      .digest("base64")}`;
  const v2a = (endpoint: string) =>
    `v2a,${sign(null, createHash("sha256").update(`${endpoint}.evt_1.${NOW}.${TEXT}`).digest(), pair.privateKey).toString("base64")}`;
  const headers = (signature: string, time: string | number = NOW) => ({
    "Webhook-Id": "evt_1",
    "webhook-timestamp": String(time),
    "webhook-signature": signature,
  });
  const check = (signature: string, more: object = {}, text: string | Uint8Array = TEXT, time: string | number = NOW) =>
    verifyWebhook(text, headers(signature, time), { secret: SECRET, now: NOW, ...more });

  it("300 seconds are not too old and not too early, 301 are", async () => {
    for (const time of [NOW - 300, NOW + 300])
      await expect(check(v1(SECRET, TEXT, time), {}, TEXT, time)).resolves.toBeTruthy();
    for (const time of [NOW - 301, NOW + 301])
      expect(await caught(check(v1(SECRET, TEXT, time), {}, TEXT, time))).toBeInstanceOf(WebhookVerificationError);
    await expect(check(v1(SECRET), { tolerance: 0 })).resolves.toBeTruthy();
    expect(await caught(check(v1(SECRET), { tolerance: 0, now: NOW + 1 }))).toBeInstanceOf(WebhookVerificationError);
  });

  it("goes by the clock of this machine", async () => {
    const time = Math.floor(Date.now() / 1000);
    await expect(check(v1(SECRET, TEXT, time), { now: undefined }, TEXT, time)).resolves.toMatchObject({ id: "evt_1" });
    const old = time - 400;
    expect((await caught(check(v1(SECRET, TEXT, old), { now: undefined }, TEXT, old))).message).toContain("too old");
  });

  it("the body is taken as text and as bytes, and in nothing else", async () => {
    const bytes = new TextEncoder().encode(TEXT);
    const inside = new Uint8Array(bytes.length + 8);
    inside.set(bytes, 4);
    for (const one of [bytes, bytes.buffer, inside.subarray(4, 4 + bytes.length), new DataView(bytes.buffer)])
      await expect(check(v1(SECRET), {}, one as Uint8Array)).resolves.toMatchObject({ data: { id: "job_1" } });
    for (const one of [JSON.parse(TEXT), null, 5, [TEXT]])
      expect((await caught(check(v1(SECRET), {}, one as string))).message).toContain("as it arrived");
  });

  it("headers come as an object, with any case, or as Headers", async () => {
    const all = headers(v1(SECRET));
    await expect(verifyWebhook(TEXT, new Headers(all), { secret: SECRET, now: NOW })).resolves.toBeTruthy();
    for (const name of Object.keys(all)) {
      for (const value of [undefined, "", ["a", "b"]]) {
        const error = await caught(
          verifyWebhook(TEXT, { ...all, [name]: value } as never, { secret: SECRET, now: NOW }),
        );
        expect(error).toBeInstanceOf(WebhookVerificationError);
        expect(error.message).toContain(name.toLowerCase());
      }
    }
  });

  it.each(["", "x", "-5", "1e9", `${NOW}x`, `x${NOW}`, `${NOW}.0`, "1".repeat(13), " "])(
    "%j is no time",
    async (time) => {
      const error = await caught(check(v1(SECRET, TEXT, time), { tolerance: 1e15 }, TEXT, time));
      expect(error).toBeInstanceOf(WebhookVerificationError);
      expect(error.message).toMatch(/timestamp header/);
    },
  );

  it("one of up to twenty signatures fits, whatever stands before and after it", async () => {
    const other = v1(secretOf("other"));
    const many = (count: number) => [...Array(count).fill(other), v1(SECRET)].join(" ");
    await expect(check(many(19))).resolves.toBeTruthy();
    expect(await caught(check(many(20)))).toBeInstanceOf(WebhookVerificationError);
    await expect(check(`${v1(SECRET)} ${other}`)).resolves.toBeTruthy();
    await expect(check(`  ${Array(25).join(" ")}${v1(SECRET)} `)).resolves.toBeTruthy();
    await expect(check(v1(SECRET), { secret: [secretOf("new"), SECRET, secretOf("x")] })).resolves.toBeTruthy();
  });

  it("each kind of signature counts for its own kind of key", async () => {
    const byKey = { secret: undefined, publicKeys: PUBLIC, endpointId: "wh_1" };
    await expect(check(v2a("wh_1"), byKey)).resolves.toBeTruthy();
    await expect(check(v2a("wh_1"), { publicKeys: [PUBLIC], endpointId: "wh_1" })).resolves.toBeTruthy();
    for (const wrong of [v2a("wh_2"), v2a("wh_1").replace("v2a,", "v1,"), v2a("wh_1").slice(4), v1(SECRET)])
      expect(await caught(check(wrong, byKey))).toBeInstanceOf(WebhookVerificationError);
    for (const wrong of [
      v1(SECRET).replace("v1,", "v2a,"),
      v1(SECRET).slice(3),
      `v1a,${v1(SECRET).slice(3)}`,
      "v1,",
      "v1,%",
    ])
      expect(await caught(check(wrong))).toBeInstanceOf(WebhookVerificationError);
  });

  it.each([
    [{ secret: undefined }, "needs the webhook's `secret`"],
    [{ secret: [] }, "needs the webhook's `secret`"],
    [{ secret: SECRET.slice(6) }, "starts with whsec_"],
    [{ secret: `x${SECRET}` }, "starts with whsec_"],
    [{ secret: "whsec_" }, "starts with whsec_"],
    [{ secret: "whsec_%" }, "starts with whsec_"],
    [{ secret: 5 }, "starts with whsec_"],
    [{ publicKeys: PUBLIC }, "needs `endpointId`"],
    [{ publicKeys: PUBLIC.slice(5), endpointId: "wh_1" }, "starts with whpk_"],
    [{ publicKeys: `x${PUBLIC}`, endpointId: "wh_1" }, "starts with whpk_"],
    [{ publicKeys: PUBLIC.slice(0, -8), endpointId: "wh_1" }, "starts with whpk_"],
    [{ publicKeys: "whpk_%", endpointId: "wh_1" }, "starts with whpk_"],
    [{ publicKeys: 5, endpointId: "wh_1" }, "starts with whpk_"],
    [{ tolerance: -1 }, "0 or more"],
    [{ tolerance: Number.NaN }, "0 or more"],
    [{ now: Number.NaN }, "Unix seconds"],
    [{ tolerance: "300" }, "0 or more"],
  ])("a mistake in the setup is no false call: %j", async (options, words) => {
    const error = await caught(check(v1(SECRET), options));
    expect(error).toBeInstanceOf(NovitoraError);
    expect(error).not.toBeInstanceOf(WebhookVerificationError);
    expect(error.message).toContain(words);
  });

  it("a signed body that is no event is refused", async () => {
    const odd = [new Uint8Array([0x22, 0xff, 0x22]), "null", "[]", '"text"', "5", "", "{", "true"];
    for (const text of odd) {
      const error = await caught(check(v1(SECRET, text), {}, text));
      expect(error).toBeInstanceOf(WebhookVerificationError);
    }
    const broken = Buffer.concat([Buffer.from('{"a":"'), Buffer.from([0xff]), Buffer.from('"}')]);
    expect(await caught(check(v1(SECRET, broken), {}, broken))).toBeInstanceOf(WebhookVerificationError);
  });
});
