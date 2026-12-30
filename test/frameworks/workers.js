// Runs worker.js in the program that Cloudflare runs it in.
import { build } from "esbuild";
import { Miniflare } from "miniflare";

const { outputFiles } = await build({
  entryPoints: ["worker.js"],
  bundle: true,
  format: "esm",
  external: ["cloudflare:workers"],
  write: false,
});
const miniflare = new Miniflare({
  modules: true,
  script: outputFiles[0].text,
  compatibilityDate: "2026-06-01",
  bindings: { NOVITORA_WEBHOOK_SECRET: process.env.NOVITORA_WEBHOOK_SECRET },
  host: "127.0.0.1",
  port: Number(process.env.PORT),
});
await miniflare.ready;
