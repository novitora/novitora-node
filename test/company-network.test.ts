// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { execFile, execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as createProxy } from "node:http";
import { createServer } from "node:https";
import { type AddressInfo, connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, expect, it } from "vitest";

// A company network: the only way out is a proxy, and the certificate is signed by somebody only the system knows.
let folder: string;
let port: number;
let proxyPort: number;
const through: string[] = [];
const closers: (() => void)[] = [];

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), "novitora-network-"));
  const openssl = (...args: string[]) => execFileSync("openssl", args, { cwd: folder, stdio: "pipe" });
  openssl(
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-days",
    "2",
    "-subj",
    "/CN=Company CA",
    "-keyout",
    "ca.key",
    "-out",
    "ca.pem",
  );
  openssl("req", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=api.test", "-keyout", "api.key", "-out", "api.csr");
  await writeFile(join(folder, "ext"), "subjectAltName=DNS:api.test");
  openssl(
    "x509",
    "-req",
    "-in",
    "api.csr",
    "-CA",
    "ca.pem",
    "-CAkey",
    "ca.key",
    "-CAcreateserial",
    "-days",
    "2",
    "-extfile",
    "ext",
    "-out",
    "api.pem",
  );
  const api = createServer(
    { key: await readFile(join(folder, "api.key")), cert: await readFile(join(folder, "api.pem")) },
    async (request, response) => {
      let size = 0;
      for await (const chunk of request) size += (chunk as Buffer).length;
      response.writeHead(201, { "content-type": "application/json" });
      response.end(JSON.stringify({ id: "job_1", status: "succeeded", size }));
    },
  );
  await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
  port = (api.address() as AddressInfo).port;
  const proxy = createProxy();
  proxy.on("connect", (request, socket) => {
    through.push(request.url ?? "");
    const out = connect(port, "127.0.0.1", () => {
      socket.write("HTTP/1.1 200 OK\r\n\r\n");
      out.pipe(socket).pipe(out);
    });
    out.on("error", () => socket.destroy());
    socket.on("error", () => out.destroy());
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  proxyPort = (proxy.address() as AddressInfo).port;
  closers.push(() => {
    api.closeAllConnections();
    api.close();
    proxy.closeAllConnections();
    proxy.close();
  });
});
afterAll(async () => {
  for (const close of closers) close();
  await rm(folder, { recursive: true, force: true });
});

const program = `
  import { Novitora } from ${JSON.stringify(new URL("../dist/esm/node-main.js", import.meta.url).href)};
  const novitora = new Novitora({ apiKey: "nvt_live_eu_x", retries: false });
  const job = await novitora.run("convert", { file: new Blob([new Uint8Array(3_000_000)]), to: "pdf" });
  console.log(job.status, job.size > 3_000_000);`;
const start = (env: Record<string, string>) =>
  promisify(execFile)(process.execPath, ["--input-type=module", "-e", program], {
    env: {
      PATH: process.env.PATH,
      NOVITORA_BASE_URL: "https://api.test",
      HTTPS_PROXY: `http://127.0.0.1:${proxyPort}`,
      ...env,
    },
  });

// On macOS and Windows the system keeps its certificates in no file. There it is one that Node.js is told about.
const variable = ["darwin", "win32"].includes(process.platform) ? "NODE_EXTRA_CA_CERTS" : "SSL_CERT_FILE";

it("sends a file through the proxy, with the system's certificate", async () => {
  const { stdout } = await start({ [variable]: join(folder, "ca.pem") });
  expect(stdout.trim()).toBe("succeeded true");
  expect(through.at(-1)).toBe("api.test:443");
});

it("a proxy that cannot be used is told without its password", async () => {
  const done = start({ HTTPS_PROXY: "http://me:hid/den@proxy.test:1" });
  await expect(done).rejects.toThrow(/^(?![\s\S]*hid)[\s\S]*The address of the proxy in HTTPS_PROXY/);
});

it("a certificate that nobody knows is still refused", async () => {
  await expect(start({})).rejects.toThrow(/certificate/);
});
