// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fromPath, hasEnded, JobFailedError, Novitora, save } from "../../src/node.js";

// The same list runs in every Novitora library (novitora-python: tests/live/test_api.py), with the same names. It needs
// NOVITORA_API_KEY; a test key is enough and costs nothing, because every file here is one of the public samples.
// NOVITORA_BASE_URL points it at another address.
const sample = (name: string) => `https://novitora.com/samples/${name}`;
const novitora = new Novitora();
let folder: string;
beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), "novitora-live-"));
});
afterAll(() => rm(folder, { recursive: true, force: true }));

describe.concurrent("live", () => {
  it("runs a tool on a link and saves the result", async () => {
    const job = await novitora.run("convert", { file: sample("invoice.docx"), to: "pdf" });
    const path = await save(novitora.download(job), folder);
    expect(path).toBe(join(folder, "invoice.pdf"));
    expect((await readFile(path)).subarray(0, 5).toString()).toBe("%PDF-");
  });

  it("sends a file from the disk", async () => {
    const response = await fetch(process.env.NOVITORA_SAMPLE_PDF ?? sample("offer.pdf"));
    await writeFile(join(folder, "offer.pdf"), new Uint8Array(await response.arrayBuffer()));
    const job = await novitora.run("compress-pdf", { file: fromPath(join(folder, "offer.pdf")) });
    expect(job.inputs[0]?.name).toBe("offer.pdf");
  });

  it("two starts with one key are one job, also with two files", async () => {
    const files = [sample("offer.pdf"), sample("terms.pdf")];
    const options = { idempotencyKey: `live-${crypto.randomUUID()}` };
    const first = await novitora.run("merge-pdf", { files }, options);
    const second = await novitora.run("merge-pdf", { files }, options);
    expect(second.id).toBe(first.id);
  });

  it("gives one job to the next before it has ended", async () => {
    const first = await novitora.start("convert", { file: sample("invoice.docx"), to: "pdf" });
    const second = await novitora.run("file-info", { file: first });
    expect(second.data?.format).toBe("pdf");
  });

  it("gives the unfinished job when the time is over, and waits on", async () => {
    const job = await novitora.run("convert", { file: sample("invoice.docx"), to: "pdf" }, { maxWait: 0 });
    expect((await novitora.wait(job.id)).status).toBe("succeeded");
  });

  it("throws when the job fails, with the job on the error", async () => {
    const error = await novitora.run("compress-pdf", { file: sample("locked.pdf") }).catch((e) => e);
    expect(error).toBeInstanceOf(JobFailedError);
    expect(error.code).toBe("password_required");
    expect(hasEnded(error.job)).toBe(true);
  });

  it("runs a batch from the disk and by link, and a file that fails stops nothing", async () => {
    const response = await fetch(process.env.NOVITORA_SAMPLE_PDF ?? sample("offer.pdf"));
    const place = join(folder, "batch.pdf");
    await writeFile(place, new Uint8Array(await response.arrayBuffer()));
    const files = [fromPath(place), sample("locked.pdf"), sample("terms.pdf")];
    const batch = await novitora.batches.run("compress-pdf", { files });
    expect(batch.counts).toMatchObject({ total: 3, succeeded: 2, failed: 1 });
    expect(batch.failures?.map((one) => [one.batch_index, one.error.code])).toEqual([[1, "password_required"]]);
    const path = await save(novitora.download(batch), join(folder, "batch.zip"));
    expect((await readFile(path)).subarray(0, 2).toString()).toBe("PK");
    const places: unknown[] = [];
    for await (const job of novitora.jobs.list({ batch_id: batch.id })) places.push(job.batch_index);
    expect(places).toEqual([0, 1, 2]);
  });

  it("names the field that is wrong", async () => {
    const wrong = novitora.run("compress-pdf", { file: sample("offer.pdf"), levl: 1 } as object);
    await expect(wrong).rejects.toMatchObject({ code: "unknown_option", param: "levl" });
  });

  it("lists, reads and deletes", async () => {
    const reference = `live-${crypto.randomUUID()}`;
    const job = await novitora.run("file-info", { file: sample("offer.pdf"), reference });
    const found: string[] = [];
    for await (const one of novitora.jobs.list({ reference })) found.push(one.id);
    expect(found).toEqual([job.id]);
    await novitora.jobs.delete(job.id);
    await expect(novitora.jobs.get(job.id)).rejects.toMatchObject({ status: 404 });
  });

  it("knows the tools and the account", async () => {
    expect((await novitora.tools.get("convert")).name).toBe("convert");
    expect((await novitora.formats.list()).data.length).toBeGreaterThan(50);
    expect((await novitora.account.get()).credits.available ?? 0).toBeGreaterThanOrEqual(0); // null with a test key
  });
});
