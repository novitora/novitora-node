// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
// Answers, names and links that nobody expects: from something that stands between, or from a file with an odd name.
import { createReadStream } from "node:fs";
import { chmod, mkdtemp, readdir, rm, stat, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  APIConnectionError,
  fromPath,
  fromStream,
  JobFailedError,
  Novitora,
  NovitoraError,
  save,
} from "../src/node.js";
import { type Answer, failure, job, json, serve } from "./server.js";

const KEY = "nvt_live_eu_topsecret";
let folder: string;
let close: (() => Promise<void>) | undefined;
beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), "novitora-test-"));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await close?.();
  close = undefined;
  await rm(folder, { recursive: true, force: true });
});
const setup = async (answer: Answer) => {
  const server = await serve(answer);
  close = server.close;
  return { ...server, novitora: new Novitora({ apiKey: KEY, baseURL: server.url, retries: false }) };
};
const errorOf = (work: Promise<unknown>) =>
  work.then(
    () => undefined,
    (error) => error,
  );
const file = (name: string, more = {}) => ({ id: "file_1", name, size: 5, label: null, url: null, ...more });

it("an answer without an end is cut off, in a success and in an error", async () => {
  let sent = 0;
  const { novitora } = await setup((request, response) => {
    response.writeHead(request.path.includes("job_1") ? 200 : 500);
    const piece = Buffer.alloc(1024 * 1024, 97);
    const more = () => {
      while (!response.destroyed && sent < 300) {
        sent++;
        if (!response.write(piece)) return void response.once("drain", more);
      }
    };
    more();
  });
  expect(await errorOf(novitora.jobs.get("job_1"))).toBeInstanceOf(APIConnectionError);
  expect(sent).toBeLessThan(150);
  sent = 0;
  expect(await errorOf(novitora.jobs.get("job_2"))).toMatchObject({ status: 500, body: undefined });
  expect(sent).toBeLessThan(150);
}, 20_000);

it("what a message repeats is one short line, without commands for a terminal", async () => {
  const words = `\u001b[2Ja\n::error::b\u009b\u202e${"c".repeat(1e5)}`;
  const { novitora } = await setup((request, response) => {
    if (request.path.includes("job_1"))
      return json(response, 400, { error: { code: words, message: words, param: 5 } });
    json(response, 200, job("failed", { error: { code: "x", message: words } }));
  });
  const refused = await errorOf(novitora.jobs.get("job_1"));
  const failed = await errorOf(novitora.wait("job_2"));
  expect(failed).toBeInstanceOf(JobFailedError);
  for (const text of [refused.message, refused.code, failed.message]) {
    expect(text).toMatch(/^ \[2Ja ::error::b {2}c+…$/);
    expect(text.length).toBeLessThan(2100);
  }
  expect(refused.param).toBeUndefined();
});

it("a server that shows what it was sent does not bring the key into an error", async () => {
  const { novitora, url } = await setup((request, response) => {
    response.writeHead(request.path.includes("job_1") ? 500 : 200);
    response.end(`debug ${request.headers.authorization}`);
  });
  for (const id of ["job_1", "job_2"]) {
    const error = await errorOf(novitora.jobs.get(id));
    expect(error.message).toContain("Bearer [API key]");
    expect(inspect(error, { depth: 9, showHidden: true })).not.toContain(KEY);
  }
  // Each call with a new key: the answer to the first one comes when the second is on its way already.
  let count = 0;
  const turning = new Novitora({ apiKey: () => `${KEY}_${++count}`, baseURL: url, retries: false });
  const errors = await Promise.all([turning.jobs.get("job_1"), turning.jobs.get("job_1")].map(errorOf));
  for (const { message } of errors) expect(message).toContain("Bearer [API key]");
});

it("a link that is no web address is refused, and never repeated", async () => {
  const { novitora, seen, url } = await setup((_, response) => response.end("BYTES"));
  const links = [
    "file:///x?secret",
    "https://[x/secret",
    `//x/secret`,
    "http://u:secret@127.0.0.1/",
    "data:,secret",
    " http://127.0.0.1/secret",
    "http:127.0.0.1/secret",
    5,
  ];
  for (const link of links) {
    for (const source of [job("succeeded", { output_count: 2, download_url: link }), file("a", { url: link })]) {
      const error = await errorOf(novitora.download(source as never));
      expect(error).toBeInstanceOf(NovitoraError);
      expect(error.message).toContain("cannot be used");
      expect(inspect(error, { depth: 9 })).not.toContain("secret");
    }
  }
  const behind = new Novitora({ apiKey: KEY, baseURL: `${url}/gate/` });
  for (const link of ["/../secret", "/a/%2e%2E/../../secret", "/..\\secret"])
    expect((await errorOf(behind.download(file("a", { url: link }) as never))).message).toContain("cannot be used");
  expect(seen).toHaveLength(0);
  expect(await (await behind.download(file("a", { url: "/a/../b" }) as never)).text()).toBe("BYTES");
  // An API in a network of its own can have a storage with plain http.
  const own = new Novitora({ apiKey: KEY, baseURL: "https://gateway.example.com" });
  expect(await (await own.download(file("a", { url: `${url}/a` }) as never)).text()).toBe("BYTES");
});

it("a part of a file goes to no other kind of address, and an id is no path", async () => {
  const big = join(folder, "big.mov");
  await writeFile(big, "");
  await truncate(big, 21 * 1024 * 1024);
  const upload = { headers: {}, parts: [{ offset: 0, size: 5, received: false, url: "" }] };
  const { novitora, seen, url } = await setup((request, response) => {
    if (request.method !== "POST") return json(response, 200, {});
    json(response, 201, { id: "..", upload });
  });
  const size = 21 * 1024 * 1024;
  const arriving = () => fromStream(createReadStream(big), { name: "big.mov", size });
  (upload.parts[0] as { size: number }).size = size;
  await expect(novitora.files.upload(fromPath(big))).rejects.toThrow("cannot be used");
  await expect(novitora.files.upload(arriving())).rejects.toThrow("cannot be used");
  (upload.parts[0] as { url: string }).url = `${url}/part`;
  await expect(novitora.files.upload(fromPath(big))).rejects.toThrow("not an id");
  await expect(novitora.files.upload(arriving())).rejects.toThrow("not an id");
  expect(seen.map((one) => one.method)).toEqual(["POST", "POST", "POST", "PUT", "POST", "PUT"]);
});

it("a result's name is a plain one on every system", async () => {
  const { novitora } = await setup((_, response) => response.end("BYTES"));
  const nameOf = async (name: string) => {
    const download = await novitora.download(file(name) as never);
    await download.stream.cancel();
    return download.name;
  };
  const names = {
    "../../.npmrc": "_npmrc",
    "..\\..\\a.pdf": "a.pdf",
    "CON.pdf": "_CON.pdf",
    "con ": "_con",
    "a\n\u0000\u001b\u009b\u202eb.pdf": "ab.pdf",
    "a:b?.pdf": "a_b_.pdf",
    " a.pdf. ": "a.pdf",
    "\ud800.pdf": "\ufffd.pdf",
    "...": "result",
    "": "result",
    "Zoë’s 👩‍💻 plan (2).tar.gz": "Zoë’s 👩‍💻 plan (2).tar.gz",
    "console.pdf": "console.pdf",
  };
  for (const [given, plain] of Object.entries(names)) expect(await nameOf(given)).toBe(plain);
  expect(await nameOf(`con${" ".repeat(252)}x`)).toBe("_con");
  expect(await nameOf(`con${" ".repeat(252)}x.pdf`)).toBe("_con.pdf");
  expect(await nameOf(`${"a".repeat(254)}.${"x".repeat(25)}`)).toBe("a".repeat(254));
  for (const letter of ["a", "é", "👩"]) {
    const name = await nameOf(`${letter.repeat(400)}.pdf`);
    expect(name).toMatch(/^(a+|é+|👩+)\.pdf$/u);
    expect(Buffer.byteLength(name)).toBeGreaterThan(250);
    expect(Buffer.byteLength(name)).toBeLessThanOrEqual(255);
  }
});

it.skipIf(process.platform === "win32")(
  "a file that only its owner may read stays so when it is replaced",
  async () => {
    const modes: number[] = [];
    const { novitora } = await setup(async (_, response) => {
      response.writeHead(200, { "content-length": 5 });
      response.write("BY");
      for (let i = 0; i < 200 && modes.length === 0; i++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        for (const name of await readdir(folder))
          if (name.endsWith(".part")) modes.push((await stat(join(folder, name))).mode & 0o777);
      }
      response.end("TES");
    });
    const target = join(folder, "private.pdf");
    await writeFile(target, "old");
    await chmod(target, 0o600);
    await save(novitora.download(file("x") as never), target);
    expect([...modes, (await stat(target)).mode & 0o777]).toEqual([0o600, 0o600]);
  },
);

it("no pause that a server asks for keeps a wait from asking again, and none makes it ask without a pause", async () => {
  const pauses: number[] = [];
  const real = globalThis.setTimeout;
  vi.stubGlobal("setTimeout", ((run: () => void, ms = 0) => {
    const isPause = ms >= 30_000 && ms !== 35_000;
    if (isPause) pauses.push(ms);
    return real(run, isPause ? 1 : ms);
  }) as typeof setTimeout);
  const { novitora } = await setup((_, response, count) =>
    json(response, 200, job(count < 3 ? "running" : "succeeded"), { "retry-after": "99999999999" }),
  );
  await novitora.wait("job_1");
  vi.unstubAllGlobals();
  expect(pauses).toEqual([60_000, 60_000]);
});

it.each([{}, { data: null }, { data: "file_1" }])(
  "an answer that is no list is said to be none: %j",
  async (answer) => {
    const { novitora } = await setup((_, response) => json(response, 200, { ...answer, next_cursor: null }));
    const all = async () => {
      for await (const _ of novitora.jobs.outputs("job_1"));
    };
    for (const ask of [all, async () => await novitora.jobs.list()]) {
      const error = await errorOf(ask());
      expect(error).toBeInstanceOf(NovitoraError);
      expect(error.message).toBe("This came instead of a list: an answer without `data`.");
    }
  },
);

it("a list that leads to the same page again ends", async () => {
  const { novitora, seen } = await setup((_, response) => json(response, 200, { data: [], next_cursor: "same" }));
  const all = async () => {
    for await (const _ of novitora.jobs.list());
  };
  await expect(all()).rejects.toThrow("same page");
  expect(seen).toHaveLength(2);
  const next: Record<string, string> = { a: "b", b: "c", c: "a" };
  const round = await setup(({ path }, response) =>
    json(response, 200, { data: [], next_cursor: next[path.split("cursor=")[1] ?? ""] ?? "a" }),
  );
  await expect(
    (async () => {
      for await (const _ of round.novitora.jobs.list());
    })(),
  ).rejects.toThrow("same page");
  expect(round.seen).toHaveLength(4);
});

it("a `fetch` of your own may answer without a stream of the web", async () => {
  const body = { id: "job_1" };
  const answer = { ok: true, status: 200, headers: new Headers(), text: async () => JSON.stringify(body) };
  for (const more of [{}, { body: { pipe: () => {} } }]) {
    const fetch = (async () => ({ ...answer, ...more })) as unknown as typeof globalThis.fetch;
    expect(await new Novitora({ apiKey: KEY, fetch }).jobs.get("job_1")).toEqual(body);
  }
});

it("an id that no address can hold is refused like any other", async () => {
  const { novitora, seen } = await setup((_, response) => json(response, 404, failure("not_found")));
  for (const id of ["", ".", "..", "\ud800"]) {
    expect(await errorOf((async () => novitora.jobs.delete(id))())).toBeInstanceOf(NovitoraError);
  }
  await errorOf(novitora.jobs.get("../account?a=b#c"));
  expect(seen.map((one) => one.path)).toEqual(["/v1/jobs/..%2Faccount%3Fa%3Db%23c"]);
});
