// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
// Read by the type check only: each line after "@ts-expect-error" has to be wrong.
import type { components, FileInput, Novitora } from "../src/index.js";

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
  for await (const one of novitora.jobs.list({ status: "failed" }))
    console.log(one.id, pages, no, text, delivery?.host, family);
};
