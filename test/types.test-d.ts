// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
// Read by the type check only: each line after "@ts-expect-error" has to be wrong.
import {
  type Batch,
  type components,
  type FileInput,
  type Novitora,
  NovitoraError,
  verifyWebhook,
} from "../src/index.js";
import { Novitora as Client, fromPath, save } from "../src/node.js";

export const check = async (novitora: Novitora, file: FileInput, name: string): Promise<void> => {
  const job = await novitora.run("convert", { file, to: "a-format-of-2028" });
  await novitora.run("compress-pdf", { file: job });
  await novitora.download(job);
  // @ts-expect-error a job has its files already
  await novitora.files.upload(job);
  // @ts-expect-error a misspelt field
  await novitora.run("compress-pdf", { file, levl: "strong" });
  // @ts-expect-error a field of another tool
  await novitora.run("merge-pdf", { file });
  await novitora.run("a-tool-of-2028", { anything: 1 });
  await novitora.run(name as string, { anything: 1 });
  const { data } = await novitora.run("file-info", { file });
  const pages: number | null | undefined = data?.page_count;
  // @ts-expect-error a fact that is a number, not a text
  const no: string | null | undefined = data?.page_count;
  const speech = await novitora.run("transcribe", { file, deliver_to: "https://storage.example.com/text" });
  const text: string | undefined = speech.data?.text;
  // @ts-expect-error a field that came later: a job you kept from before has none, not even null
  const delivery: components["schemas"]["JobDelivery"] | null = speech.delivery;
  // @ts-expect-error that the licence allows it is said, never left out
  await novitora.fonts.add({ file });
  const { family }: { family: string | null } = await novitora.fonts.add({ file, licensed: true });
  const batch: Batch = await novitora.batches.run("convert", { files: [file, job], to: "a-format-of-2028" });
  await novitora.batches.start("merge-pdf", { jobs: [{ files: [file] }, { files: [job], file_name: "all" }] });
  // @ts-expect-error this tool takes several files for one job, so its batch takes `jobs`
  await novitora.batches.run("merge-pdf", { files: [file] });
  // @ts-expect-error a misspelt field in an entry
  await novitora.batches.run("compress-pdf", { jobs: [{ file, levl: "strong" }] });
  await novitora.batches.run(name as string, { files: [file], anything: 1 });
  await novitora.batches.wait(batch, { onUpdate: ({ counts }) => console.log(counts.succeeded) });
  await novitora.download(batch);
  await novitora.account.get().catch((error: unknown) => error instanceof NovitoraError && error.code === "ENOENT");
  // What the environment or a caller holds may be missing. The library takes that as left out, or says so itself.
  const { MY_KEY, NOVITORA_WEBHOOK_SECRET } = process.env;
  const maybe: { maxWait?: number; name?: string; isStrict?: boolean } = {};
  await new Client({ apiKey: MY_KEY, baseURL: undefined, fetch: undefined }).run(
    "convert",
    { file },
    { maxWait: maybe.maxWait, maxTotal: maybe.maxWait, failOnWarnings: maybe.isStrict },
  );
  await save(novitora.download(job), "a.pdf", { thenDelete: maybe.isStrict, maxTotal: maybe.maxWait });
  await novitora.start("convert", { file: fromPath("a.docx", { name: maybe.name }) }, { idempotencyKey: maybe.name });
  await verifyWebhook("", {}, { secret: NOVITORA_WEBHOOK_SECRET, publicKeys: undefined, now: undefined });
  const event = await verifyWebhook<Batch>("", {}, { secret: "whsec_" });
  console.log(event.data.counts.failed);
  for await (const one of novitora.jobs.list({ batch_id: batch.id, status: "failed" }))
    console.log(one.id, pages, no, text, delivery?.host, family);
};
