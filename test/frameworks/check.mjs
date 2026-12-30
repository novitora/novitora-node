// Usage: npm run build && npm --prefix test/frameworks ci --ignore-scripts && node test/frameworks/check.mjs [name …|--all]
// Starts a small program in each framework that the README names, with the packed library, and sends it signed events as
// the API does: right ones, too old, changed, with a wrong secret, twice, two at once, of an unknown kind, and one
// whose function fails the first time. Bun and Deno are left out where they are not installed, but not with --all.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL(".", import.meta.url));
const root = join(here, "../..");
process.chdir(here);

const bin = (name) => join(here, "node_modules/.bin", name);
const JSON_FIRST = /^Novitora webhook: Something read the body before the handler, .*$/gm;
const programs = {
  http: { run: ["node", "http.js"] },
  express: { run: ["node", "express.js"], json: "/other" },
  "express 4": { run: ["node", "express4.js"], paths: ["/novitora", "/raw"] },
  "express, json first": {
    run: ["node", "express-json-first.js"],
    tooLate: "/novitora",
    says: /above app\.use\(express\.json\(\)\)/,
  },
  fastify: { run: ["node", "fastify.js"], json: "/other" },
  "fastify, json first": { run: ["node", "fastify-json-first.js"], tooLate: "/novitora", says: /addContentTypeParser/ },
  hono: { run: ["node", "hono.js"], tooLate: "/too-late", says: /In Hono, put this route above/, paths: ["/novitora"] },
  workers: { run: ["node", "workers.js"] },
  next: {
    build: [bin("next"), "build", "next"],
    run: [bin("next"), "start", "next", "-H", "127.0.0.1"],
    paths: ["/novitora", "/api/novitora"],
    tooLate: "/api/too-late",
    says: /bodyParser: false/,
  },
  sveltekit: { build: [bin("vite"), "build"], cwd: "sveltekit", run: ["node", "sveltekit/build/index.js"] },
  astro: {
    build: [bin("astro"), "build", "--root", "astro"],
    run: ["node", "astro/dist/server/entry.mjs"],
    litter: "astro/.astro", // types that the check of the licence headers would find
  },
  bun: { run: ["bun", "bun.js"], needs: "bun" },
  deno: { run: ["deno", "run", "-A", "deno.js"], needs: "deno" },
};

const secret = () => `whsec_${randomBytes(24).toString("base64")}`;
const [current, old, wrong] = [secret(), secret(), secret()];
const now = () => Math.floor(Date.now() / 1000);
const event = (type = "job.succeeded", reference = null) => {
  const id = randomUUID();
  return {
    id: `evt_${id}`,
    type,
    timestamp: new Date().toISOString(),
    data: { id: `job_${id}`, reference, note: "ж" },
  };
};
const signed = (given, { by = current, at = now(), body = JSON.stringify(given) } = {}) => {
  const key = Buffer.from(by.slice(6), "base64");
  const signature = createHmac("sha256", key).update(`${given.id}.${at}.${body}`).digest("base64");
  return {
    body,
    headers: {
      "content-type": "application/json",
      "webhook-id": given.id,
      "webhook-timestamp": `${at}`,
      "webhook-signature": `v1,${signature}`,
    },
  };
};

const freePort = () =>
  new Promise((resolve) => {
    const server = createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });

const has = (program) => {
  try {
    execFileSync(program, ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
};

const check = async (name, { build, cwd, run, paths, json, tooLate, says, litter }) => {
  const env = {
    ...process.env,
    NOVITORA_WEBHOOK_SECRET: `${current} ${old}`,
    NEXT_TELEMETRY_DISABLED: "1",
    ASTRO_TELEMETRY_DISABLED: "1",
  };
  // Without the secret, as on a machine that only builds.
  if (build)
    execFileSync(build[0], build.slice(1), {
      cwd: cwd && join(here, cwd),
      env: { ...env, NOVITORA_WEBHOOK_SECRET: "" },
      stdio: "pipe",
    });
  const port = await freePort();
  const child = spawn(run[0], run.slice(1), { env: { ...env, PORT: `${port}`, HOST: "127.0.0.1" }, detached: true });
  let log = "";
  child.stdout.on("data", (text) => (log += text));
  child.stderr.on("data", (text) => (log += text));
  const post = async (path, message) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, { method: "POST", ...message });
    return [response.status, await response.text()];
  };
  const ran = async (given) => {
    await new Promise((resolve) => setTimeout(resolve, 50)); // the line comes through a pipe
    return log.split("\n").filter((line) => line.trim() === `ran ${given.data.id}`).length;
  };
  try {
    const end = Date.now() + 30_000;
    while (
      !(await fetch(`http://127.0.0.1:${port}/`).then(
        () => true,
        () => false,
      ))
    ) {
      if (Date.now() > end || child.exitCode !== null) throw new Error("the program does not answer");
      await new Promise((resolve) => setTimeout(resolve, 100));
    }

    for (const path of paths ?? (tooLate ? [] : ["/novitora"])) {
      const expect = async (what, given, status, times, options) => {
        const answer = await post(path, signed(given, options));
        assert.equal(answer[0], status, `${path}, ${what}: ${answer}`);
        assert.equal(await ran(given), times, `${path}, ${what}: the function ran a wrong number of times`);
      };
      const right = event();
      await expect("right", right, 200, 1);
      await expect("the same again", right, 200, 1);
      await expect("signed with the old secret", event(), 200, 1, { by: old });
      await expect("too old", event(), 400, 0, { at: now() - 310 });
      const changed = event();
      const message = signed(changed);
      message.body = message.body.replace("ж", "з");
      assert.equal((await post(path, message))[0], 400, `${path}, changed on the way`);
      assert.equal(await ran(changed), 0, `${path}, changed on the way: the function ran`);
      await expect("wrong secret", event(), 400, 0, { by: wrong });
      await expect("unknown kind", event("job.thought_about"), 200, 0);
      const fails = event("job.succeeded", "fails once");
      await expect("a function that fails", fails, 500, 1);
      await expect("the next try", fails, 200, 2);
      await expect("one more", fails, 200, 2);
      const slow = event("job.succeeded", "slow");
      const answers = await Promise.all([post(path, signed(slow)), post(path, signed(slow))]);
      assert.deepEqual(answers.map(([status]) => status).sort(), [200, 409], `${path}, two at once`);
      assert.equal(await ran(slow), 1, `${path}, two at once: the function ran a wrong number of times`);
    }
    if (json)
      assert.deepEqual(await post(json, { body: '{"a":1}', headers: { "content-type": "application/json" } }), [
        200,
        '{"a":1}',
      ]);
    if (tooLate) {
      const before = log.match(JSON_FIRST)?.length ?? 0;
      const given = event();
      assert.equal((await post(tooLate, signed(given)))[0], 500, `${tooLate}, the body was read before`);
      assert.equal(await ran(given), 0);
      const lines = log.match(JSON_FIRST) ?? [];
      assert.equal(lines.length - before, 1, `${tooLate}: the log needs one line`);
      assert.match(lines.at(-1), says);
    }
  } catch (error) {
    throw new Error(`${error.message}\n--- log of ${name}\n${log.slice(-3000)}`);
  } finally {
    child.kill();
    if (litter) rmSync(join(here, litter), { recursive: true, force: true });
  }
};

// The programs of the README as they stand there, only at a port that is free.
const examples = [...readFileSync(join(root, "README.md"), "utf8").matchAll(/^```js\n(import .*?)^```/gms)].map(
  ([, code]) => code,
);
assert.equal(examples.length, 2, "the README has other programs than those that are tried here");
const readme = async (code, index) => {
  const file = join(here, `.readme-${index}.js`);
  const port = await freePort();
  assert.match(code, /3000/);
  writeFileSync(file, code.replace("3000", `${port}`));
  const child = spawn("node", [file], { env: { ...process.env, NOVITORA_WEBHOOK_SECRET: current } });
  let log = "";
  for (const one of [child.stdout, child.stderr]) one.on("data", (text) => (log += text));
  const post = (message) =>
    fetch(`http://127.0.0.1:${port}/novitora`, { method: "POST", ...message }).then((r) => r.status);
  try {
    for (let i = 0; i < 100 && !(await post(signed(event("x"))).catch(() => 0)); i++)
      await new Promise((r) => setTimeout(r, 100));
    const right = event();
    const answers = [await post(signed(right)), await post(signed(right)), await post(signed(event(), { by: wrong }))];
    assert.deepEqual(answers, [200, 200, 400], `${answers}\n${log}`);
    assert.equal(log.split(right.data.id).length, 2, log);
  } finally {
    child.kill();
    rmSync(file);
  }
};

const all = process.argv.includes("--all");
const named = process.argv.slice(2).filter((name) => name !== "--all");
for (const name of named) assert.ok(programs[name], `there is no program ${name}`);
const scratch = join(tmpdir(), `novitora-frameworks-${process.pid}`);
mkdirSync(scratch);
const target = join(here, "node_modules/@novitora/sdk");
try {
  const npm = (args) => execFileSync("npm", args, { cwd: root, encoding: "utf8", shell: process.platform === "win32" });
  const [{ filename }] = JSON.parse(npm(["pack", "--json", "--pack-destination", scratch]));
  rmSync(target, { recursive: true, force: true });
  mkdirSync(target, { recursive: true });
  execFileSync("tar", ["-xzf", join(scratch, filename), "-C", target, "--strip-components=1"]);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

execFileSync("node", [join(here, "node_modules/typescript/bin/tsc"), "-p", "."], { stdio: "inherit" });
console.log("frameworks: the types fit");
await Promise.all(examples.map(readme));
console.log(`frameworks: ${examples.length} programs of the README ok`);

let failed = 0;
const chosen = Object.entries(programs).filter(([name, one]) =>
  named.length ? named.includes(name) : all || !one.needs || has(one.needs),
);
const waiting = [...chosen];
const next = async () => {
  for (let one = waiting.shift(); one; one = waiting.shift()) {
    const [name, program] = one;
    try {
      await check(name, program);
      console.log(`frameworks: ${name} ok`);
    } catch (error) {
      failed++;
      console.error(`frameworks: ${name} FAILED: ${error.message}\n${error.stdout ?? ""}${error.stderr ?? ""}`);
    }
  }
};
await Promise.all([next(), next(), next()]); // three at a time: a build takes all the machine it can get
console.log(`frameworks: ${chosen.length - failed} of ${chosen.length} ok`);
process.exit(failed ? 1 : 0);
