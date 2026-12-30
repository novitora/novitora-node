// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

beforeEach(() => vi.resetModules());
afterEach(() => vi.unstubAllGlobals());

/** Whether the entry for Node.js, loaded in a runtime of this name, sends with the `fetch` for proxies and certificates. */
const sendsWithNode = async (entry: "node" | "node-main", userAgent: string | undefined): Promise<boolean> => {
  vi.stubGlobal("navigator", userAgent === undefined ? undefined : { userAgent });
  await import(`../src/${entry}.ts`);
  const [{ runtime }, { nodeFetch }] = await Promise.all([import("../src/runtime.js"), import("../src/node-fetch.js")]);
  return runtime.fetch === nodeFetch;
};

describe.each(["node", "node-main"] as const)("the entry %s", (entry) => {
  // Without a name: Node.js that was started with --no-experimental-global-navigator.
  it.each([
    "Node.js/22",
    "Node.js/26",
    "Bun/1.5.0",
    "Mozilla/5.0 (X11; Linux x86_64) Chrome/150.0.0.0 Electron/45.8.2",
    undefined,
  ])("sends through the proxy and with the certificates of the system in %s", async (userAgent) =>
    expect(await sendsWithNode(entry, userAgent)).toBe(true),
  );

  // Only their own `fetch` can be relied on when a call is stopped or its answer gets lost.
  it.each(["Deno/2.6.10", "Deno/2.9.10", "Deno/3.0.1", "Deno/2.1.4 (variant; SupabaseEdgeRuntime/1.84.1)"])(
    "leaves the sending to the runtime in %s",
    async (userAgent) => expect(await sendsWithNode(entry, userAgent)).toBe(false),
  );
});

it("a web page has events with one more line, and hears so without it", async () => {
  const { Novitora } = await import("../src/index.js");
  const { runtime } = await import("../src/runtime.js");
  delete runtime.events; // as in a page, where nothing has set it
  const make = () => new Novitora({ apiKey: "nvt_test_eu_abcdefgh", onEvent: () => {} });
  expect(make).toThrow('import "@novitora/sdk/events"');
  expect(() => new Novitora({ apiKey: "nvt_test_eu_abcdefgh" })).not.toThrow();
  await import("../src/web-events.js");
  expect(make).not.toThrow();
});

describe("the made-up browser of Jest", () => {
  it("has no TextEncoder, and the library loads there", async () => {
    vi.stubGlobal("TextEncoder", undefined);
    expect((await import("../src/node-main.js")).Novitora).toBeTypeOf("function");
    expect((await import("../src/webhook-handlers.js")).nodeWebhookHandler).toBeTypeOf("function");
  });

  it("has no fetch either, and the library says so", async () => {
    for (const name of ["fetch", "Headers", "Response"]) vi.stubGlobal(name, undefined);
    const { Novitora } = await import("../src/node-main.js");
    expect(() => new Novitora({ apiKey: "nvt_tmp_eu_x" })).toThrow("There is no fetch here: pass one as `fetch`.");
    expect(new Novitora({ apiKey: "nvt_tmp_eu_x", fetch: async () => new Response() })).toBeInstanceOf(Novitora);
  });
});
