// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { type AddressInfo, connect, createServer, type Socket } from "node:net";
import { afterEach, expect, it, vi } from "vitest";
import { Novitora } from "../src/node.js";
import { job, json, serve } from "./server.js";

const closers: (() => unknown)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of closers.splice(0)) await close();
});

/** Four connections that were used, and a way in between that then forgets them: no answer comes, and no end either. */
const forgotten = async (retries: boolean) => {
  const server = await serve((_, response) => setTimeout(() => json(response, 200, job("succeeded")), 20));
  const open = new Set<Socket>();
  let lost = new Set<Socket>();
  const way = createServer((near) => {
    const far = connect(Number(new URL(server.url).port), "127.0.0.1");
    open.add(near);
    near.on("data", (bytes) => lost.has(near) || far.write(bytes)).on("error", () => {});
    far.on("data", (bytes) => near.write(bytes)).on("error", () => {});
  });
  await new Promise<void>((resolve) => way.listen(0, "127.0.0.1", resolve));
  closers.push(server.close, () => {
    for (const socket of open) socket.destroy();
    way.close();
  });
  const baseURL = `http://127.0.0.1:${(way.address() as AddressInfo).port}`;
  const novitora = new Novitora({ apiKey: "nvt_live_eu_x", baseURL, timeout: 1000, retries });
  await Promise.all([1, 2, 3, 4].map(() => novitora.jobs.get("job_1")));
  expect(open.size).toBe(4);
  lost = new Set(open);
  return { novitora, open };
};

it("a connection that was quiet for minutes is not used again: the network can have forgotten it", async () => {
  const { novitora, open } = await forgotten(false);
  const now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now + 10 * 60_000);
  expect((await novitora.jobs.get("job_1")).id).toBe("job_1");
  await novitora.jobs.get("job_1"); // the new one is used again
  expect(open.size).toBe(5);
});

it("when one connection is dead the next try takes a new one, not the next dead one", async () => {
  const { novitora, open } = await forgotten(true);
  expect((await novitora.jobs.get("job_1")).id).toBe("job_1");
  expect(open.size).toBe(5);
});
