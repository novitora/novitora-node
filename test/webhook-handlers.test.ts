// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
// What does not depend on a framework. `test/frameworks/check.mjs` tries the handlers inside each of them.
import { createHash, createHmac, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { request as call, createServer } from "node:http";
import { connect, createServer as createServer2 } from "node:http2";
import type { AddressInfo } from "node:net";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  nodeWebhookHandler,
  type WebhookHandlerOptions,
  type WebhookStore,
  webhookHandler,
} from "../src/webhook-handlers.js";
import { memory } from "../src/webhook-memory.js";

const secret = `whsec_${randomBytes(24).toString("base64")}`;
let count = 0;
const message = (type = "job.succeeded", { id = `evt_${++count}`, data = { id: "job_1" } as object } = {}) => {
  const body = JSON.stringify({ id, type, timestamp: "2026-12-21T10:00:04Z", data });
  const time = Math.floor(Date.now() / 1000);
  const signature = createHmac("sha256", Buffer.from(secret.slice(6), "base64")).update(`${id}.${time}.${body}`);
  return {
    body,
    headers: {
      "webhook-id": id,
      "webhook-timestamp": `${time}`,
      "webhook-signature": `v1,${signature.digest("base64")}`,
    },
  };
};
const requestOf = (given = message()) => new Request("http://localhost/novitora", { method: "POST", ...given });

const log = vi.spyOn(console, "error");
const warn = vi.spyOn(console, "warn");
beforeEach(() => {
  vi.stubEnv("NOVITORA_WEBHOOK_SECRET", secret);
  for (const one of [log, warn]) one.mockReset().mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("a store of your own", () => {
  const redis = () => {
    const kept = new Map<string, { value: string; seconds: number }>();
    const store: WebhookStore = {
      take: async (id, seconds) => {
        const one = kept.get(id);
        if (one) return one.value;
        kept.set(id, { value: "running", seconds });
        return "new";
      },
      done: async (id, seconds) => void kept.set(id, { value: "done", seconds }),
      free: async (id) => void kept.delete(id),
    };
    return { kept, store };
  };

  it("lets one of two servers work on an event, and frees it after a failure", async () => {
    const { kept, store } = redis();
    const work = vi.fn(async () => void (await new Promise((resolve) => setTimeout(resolve, 20))));
    work.mockRejectedValueOnce(new Error("no"));
    const servers = [1, 2].map(() => webhookHandler({ "job.succeeded": work }, { store }));
    const given = message();
    const both = async () => (await Promise.all(servers.map((one) => one(requestOf(given))))).map((r) => r.status);
    expect(await servers[0]?.(requestOf(given))).toMatchObject({ status: 500 });
    expect(kept.size).toBe(0);
    expect((await both()).sort()).toEqual([200, 409]);
    expect(await both()).toEqual([200, 200]);
    expect(work).toHaveBeenCalledTimes(2);
    expect([...kept.values()]).toEqual([{ value: "done", seconds: 30 * 24 * 3600 }]);
  });

  it("that cannot answer keeps the function from running", async () => {
    const { store } = redis();
    const work = vi.fn();
    const take = () => Promise.reject(new Error("Redis is away"));
    const answer = await webhookHandler({ "job.succeeded": work }, { store: { ...store, take } })(requestOf());
    expect([answer.status, work.mock.calls.length]).toEqual([500, 0]);
    expect(log.mock.calls).toEqual([["Novitora webhook: The store's take() failed: Error: Redis is away"]]);
  });

  it("that forgets to mark the work brings no second try", async () => {
    const { store } = redis();
    const done = () => Promise.reject(new Error("Redis is away"));
    const answer = await webhookHandler({ "job.succeeded": () => {} }, { store: { ...store, done } })(requestOf());
    expect([answer.status, log.mock.calls.length]).toEqual([200, 1]);
  });

  it("hears the id alone when an event is freed", async () => {
    const free = vi.fn();
    const store = { ...redis().store, free };
    const { body, headers } = message();
    const fail = () => Promise.reject(new Error("no"));
    await webhookHandler({ "job.succeeded": fail }, { store })(requestOf({ body, headers }));
    expect(free.mock.calls).toEqual([[headers["webhook-id"]]]);
  });

  it("is not asked to free an event that ran out long ago", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { store } = redis();
    const free = vi.fn();
    const work = () => {
      vi.setSystemTime(Date.now() + 11 * 60_000);
      throw new Error("after eleven minutes");
    };
    const answer = await webhookHandler({ "job.succeeded": work }, { store: { ...store, free } })(requestOf());
    expect([answer.status, free.mock.calls.length]).toEqual([500, 0]);
  });
});

describe("the memory of one server", () => {
  it("gives an event back when the one who had it never came to an end", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const work = vi.fn(() => new Promise(() => {}));
    const handler = webhookHandler({ "job.succeeded": work });
    const again = () => requestOf(message("job.succeeded", { id: "evt_stopped" }));
    void handler(again());
    await vi.waitFor(() => expect(work).toHaveBeenCalledTimes(1));
    expect((await handler(again())).status).toBe(409);
    vi.setSystemTime(Date.now() + 10 * 60_000);
    void handler(again());
    await vi.waitFor(() => expect(work).toHaveBeenCalledTimes(2));
  });

  it("forgets the oldest first, and what never came to an end too", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const remembered = memory(3);
    for (const id of ["a", "b", "c", "one more, while all are at work"]) remembered.take(id, 600);
    expect(remembered.events.size).toBe(4);
    vi.setSystemTime(Date.now() + 601_000);
    for (const id of ["d", "e", "f"]) {
      remembered.take(id, 600);
      remembered.done(id, 6000);
      expect(remembered.events.size).toBe(3);
    }
    expect([...remembered.events.keys()]).toEqual(["d", "e", "f"]);
    remembered.take("g", 600);
    remembered.done("g", 6000);
    expect([...remembered.events.keys()]).toEqual(["e", "f", "g"]);
    // Who comes too late to give it back does not make undone what is done.
    remembered.free("g");
    expect(remembered.take("g", 600)).toBe("done");
  });

  it("is one for each handler, because an event has the same id at every address", async () => {
    const work = vi.fn();
    const given = message();
    for (const handler of [webhookHandler({ "job.succeeded": work }), webhookHandler({ "job.succeeded": work })])
      expect((await handler(requestOf(given))).status).toBe(200);
    expect(work).toHaveBeenCalledTimes(2);
  });
});

it("gives the function the job or the batch, and the event", async () => {
  const work = vi.fn();
  await webhookHandler({ "batch.finished": work })(
    requestOf(message("batch.finished", { id: "evt_batch", data: { id: "batch_1" } })),
  );
  expect(work.mock.calls).toEqual([[{ id: "batch_1" }, expect.objectContaining({ id: "evt_batch" })]]);
});

it("says what failed in the log, and nothing of it to the caller", async () => {
  const error = new Error("invoice is undefined");
  const handlers = {
    "job.succeeded": () => {
      throw error;
    },
  };
  const answer = await webhookHandler(handlers)(requestOf(message("job.succeeded", { id: "evt_log" })));
  expect(await answer.text()).toBe("The work on this event failed.");
  expect(log.mock.calls).toEqual([
    ["Novitora webhook: your function for job.succeeded failed at evt_log. We send it again.", error],
  ]);
  const onError = vi.fn();
  await webhookHandler(handlers, { onError })(requestOf());
  expect(onError).toHaveBeenCalledWith(error, expect.objectContaining({ type: "job.succeeded" }));
  const broken = vi.fn().mockRejectedValue(new Error("no network"));
  expect((await webhookHandler(handlers, { onError: broken })(requestOf())).status).toBe(500);
});

describe("a mistake in the setup", () => {
  it.each<[string, string, WebhookHandlerOptions]>([
    ["no secret", "", {}],
    ["half a secret", "", { secret: "abc" }],
    ["an empty secret", secret, { secret: "" }],
    ["a secret that is only a comma", secret, { secret: " , " }],
    ["public keys without the webhook's id", secret, { publicKeys: ["whpk_x"] }],
  ])("is a 500 with a line in the log: %s", async (_, inEnv, options) => {
    vi.stubEnv("NOVITORA_WEBHOOK_SECRET", inEnv);
    const answer = await webhookHandler({ "job.succeeded": () => {} }, options)(requestOf());
    expect([answer.status, log.mock.calls.length]).toEqual([500, 1]);
  });

  it("is said at once when the code is wrong", async () => {
    expect(() => webhookHandler({ "job.succeeded": undefined as never, "job.failed": "x" as never })).toThrow(
      /"job.failed" is no function/,
    );
    expect(() => webhookHandler({}, { secrets: [secret] } as never)).toThrow(/no option called secrets/);
    expect(warn).not.toHaveBeenCalled();
    webhookHandler({ "job.suceeded": () => {} } as never);
    expect(warn).toHaveBeenCalledTimes(1);
    await expect(webhookHandler({})({ method: "POST", headers: {} } as never)).rejects.toThrow(/nodeWebhookHandler/);
    await expect(nodeWebhookHandler({})(requestOf() as never, undefined as never)).rejects.toThrow(/webhookHandler/);
  });
});

it("takes a list of secrets that ends in a comma", async () => {
  expect((await webhookHandler({}, { secret: `${secret}, ` })(requestOf())).status).toBe(200);
  // As an environment gives it when the change is over.
  expect((await webhookHandler({}, { secret: [secret, undefined] })(requestOf())).status).toBe(200);
  expect((await webhookHandler({}, { secret: [undefined] })(requestOf())).status).toBe(500);
});

it("needs no secret beside public keys, also when it is given as an empty text", async () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  const { body, headers } = message();
  const text = `we_1.${headers["webhook-id"]}.${headers["webhook-timestamp"]}.${body}`;
  const signature = sign(null, createHash("sha256").update(text).digest(), privateKey).toString("base64");
  const given = { body, headers: { ...headers, "webhook-signature": `v2a,${signature}` } };
  const publicKeys = `whpk_${raw.toString("base64")}`;
  for (const none of [undefined, ""]) {
    const handler = webhookHandler({}, { secret: none, publicKeys, endpointId: "we_1" });
    expect((await handler(requestOf(given))).status).toBe(200);
  }
});

describe("a body", () => {
  it("that was read before is told apart from a false call", async () => {
    const read = requestOf();
    await read.text();
    expect((await webhookHandler({})(read)).status).toBe(500);
    expect(log.mock.calls[0]?.[0]).toMatch(/request\.clone\(\)/);
  });

  const listen = async (handler: Parameters<typeof createServer>[1]) => {
    const server = createServer(handler);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return { server, port: (server.address() as AddressInfo).port };
  };

  it.each(["web", "node"])("of more than 10 MB is not kept: %s", async (kind) => {
    const big = Buffer.alloc(1024 * 1024);
    let sent = 0;
    if (kind === "web") {
      const body = new ReadableStream({
        pull(controller) {
          if (sent++ < 30) controller.enqueue(big);
          else controller.close();
        },
      });
      const request = new Request("http://localhost/", { method: "POST", body, duplex: "half" } as RequestInit);
      expect((await webhookHandler({})(request)).status).toBe(413);
      expect(sent).toBeLessThan(20);
      return;
    }
    // Asked at the server: the sender may see nothing but a closed door, as on Windows, because it is still sending.
    const answered = vi.fn();
    const handler = nodeWebhookHandler({});
    const { server, port } = await listen(async (request, response) => {
      await handler(request, response);
      answered(response.statusCode);
    });
    const outgoing = call({ port, host: "127.0.0.1", method: "POST" });
    outgoing.on("error", () => {});
    const more = () => {
      if (sent++ < 11) outgoing.write(big, more);
    };
    more();
    await vi.waitFor(() => expect(answered.mock.calls).toEqual([[413]]));
    outgoing.destroy();
    server.closeAllConnections();
    server.close();
  });

  it("is refused over HTTP/2 too, where nobody may say `connection`", async () => {
    const server = createServer2(nodeWebhookHandler({}) as never);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const session = connect(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    const stream = session.request({ ":method": "POST", ":path": "/" });
    stream.on("error", () => {});
    const status = new Promise((resolve) => stream.on("response", (headers) => resolve(headers[":status"])));
    stream.end(Buffer.alloc(11 * 1024 * 1024));
    expect(await status).toBe(413);
    session.destroy();
    server.close();
  });

  it("may come in tiny pieces, and none of them is kept", async () => {
    const { body, headers } = message();
    const bytes = Buffer.from(body);
    const piece = new Uint8Array(1); // one for all, so that whoever keeps the pieces gets the last one many times
    let at = 0;
    const tiny = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (at === bytes.length) return controller.close();
          piece[0] = bytes[at++] as number;
          controller.enqueue(piece);
        },
      },
      { highWaterMark: 0 },
    );
    const init = { method: "POST", headers, body: tiny, duplex: "half" } as RequestInit;
    expect((await webhookHandler({})(new Request("http://localhost/", init))).status).toBe(200);
  });

  it("that is empty is a false call, and no mistake of this server", async () => {
    const { headers } = message();
    for (const [body, more] of [
      [Buffer.alloc(0), {}],
      ["", { "transfer-encoding": "chunked" }],
      [{}, { "content-length": "0" }],
      [{}, { "content-length": "00" }],
    ] as const) {
      const response = { statusCode: 0, setHeader: () => {}, end: vi.fn() };
      const request = { method: "POST", headers: { ...headers, ...more }, body, on: () => {}, readableEnded: true };
      await nodeWebhookHandler({})(request, response);
      expect(response.statusCode).toBe(400);
    }
    // Something was sent, and is gone.
    const response = { statusCode: 0, setHeader: () => {}, end: vi.fn() };
    const request = { method: "POST", headers: { ...headers, "content-length": "9" }, body: "" };
    await nodeWebhookHandler({})(request, response);
    expect(response.statusCode).toBe(500);
  });

  it("whose sender left before the handler began ends at once", async () => {
    const statuses: number[] = [];
    const { server, port } = await listen(async (request, response) => {
      await new Promise((resolve) => request.on("close", resolve));
      await nodeWebhookHandler({})(request, response);
      statuses.push(response.statusCode);
    });
    const outgoing = call({ port, host: "127.0.0.1", method: "POST", headers: { "content-length": "100" } });
    outgoing.on("error", () => {});
    outgoing.write("{", () => outgoing.destroy());
    await vi.waitFor(() => expect(statuses).toEqual([400]));
    server.close();
  });

  it("whose stream is broken already does not end the program", async () => {
    const heard = vi.fn();
    process.once("uncaughtException", heard);
    const raw = new PassThrough();
    raw.destroy(new Error("reset"));
    const response = { statusCode: 0, setHeader: () => {}, end: vi.fn() };
    await nodeWebhookHandler({})({ method: "POST", headers: message().headers, raw } as never, response);
    await new Promise((resolve) => setImmediate(resolve));
    process.off("uncaughtException", heard);
    expect([response.statusCode, heard.mock.calls.length]).toEqual([400, 0]);
  });

  it("that breaks off inside a Request is a false call", async () => {
    const body = new ReadableStream({ pull: (controller) => controller.error(new TypeError("terminated")) });
    const init = { method: "POST", headers: message().headers, body, duplex: "half" } as RequestInit;
    expect((await webhookHandler({})(new Request("http://localhost/", init))).status).toBe(400);
  });

  it("that breaks off leaves the server standing", async () => {
    const ended = vi.fn();
    const handler = nodeWebhookHandler({}, { onError: ended });
    const { server, port } = await listen(handler);
    const outgoing = call({ port, host: "127.0.0.1", method: "POST", headers: { "content-length": "100" } });
    outgoing.on("error", () => {});
    outgoing.write("{", () => outgoing.destroy());
    await vi.waitFor(() => expect(ended).toHaveBeenCalledTimes(1));
    expect(await fetch(`http://127.0.0.1:${port}/`).then((answer) => answer.status)).toBe(405);
    server.closeAllConnections();
    server.close();
  });

  it.each([
    [
      "rawBody, as Firebase and NestJS give it",
      (body: string) => ({ rawBody: Buffer.from(body), body: JSON.parse(body) }),
    ],
    ["text", (body: string) => ({ body })],
    ["bytes", (body: string) => ({ body: new Uint8Array(Buffer.from(body)) })],
  ])("comes as %s", async (_, give) => {
    const { body, headers } = message();
    const response = { statusCode: 0, setHeader: () => {}, end: vi.fn() };
    const work = vi.fn();
    await nodeWebhookHandler({ "job.succeeded": work })({ method: "POST", headers, ...give(body) }, response);
    expect([response.statusCode, work.mock.calls.length]).toEqual([200, 1]);
  });
});
