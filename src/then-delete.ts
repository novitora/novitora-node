// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { AbortError, NotFoundError, NovitoraError } from "./errors.js";
import { forEach, type Sent } from "./files.js";
import type { components } from "./generated/openapi.js";
import { Jobs } from "./generated/resources.js";
import { type RequestOptions, segment, type Transport } from "./transport.js";
import type { Watch } from "./watch.js";

type Schemas = components["schemas"];

export type Thing = Schemas["Job"] | Schemas["Batch"] | Schemas["FileObject"];

const isBatch = (thing: Thing): thing is Schemas["Batch"] => "counts" in thing;
const isJob = (thing: Thing): thing is Schemas["Job"] => "outputs" in thing;

/**
 * Puts the job or the batch on an error, so that whoever catches it can fetch the result later. Its link opens without a
 * key, so a log of the error does not show it.
 */
export const about = <E>(thing: { id: string } | undefined, error: E): E => {
  const kind = /^(job|batch)_/.exec(thing?.id ?? "")?.[1] as "job" | "batch" | undefined;
  if (kind && error instanceof NovitoraError && !error[kind])
    Object.defineProperty(error, kind, { value: thing, enumerable: false });
  return error;
};

/** Where a result comes from. A result that is still on its way to the caller has one too, and `stop` ends the way. */
export interface Origin {
  client: Transport;
  /** Until it was read only its id is known, and that is enough to wait for it. */
  thing: { id: string } | undefined;
  /** Of the result, as it is known at its end: a repair on the way can correct what the first answer said. */
  size: number | null;
  /** Of the download itself, once it is known where the bytes are. */
  watch?: Watch;
  stop: (reason?: unknown) => void;
}
const origins = new WeakMap<object, Origin>();
export const setOrigin = (download: object, origin: Origin): void => void origins.set(download, origin);
export const originOf = (download: object): Origin | undefined => origins.get(download);

/** More ids than this are not remembered. The oldest go first. */
const MOST_REMEMBERED = 100_000;
/** The ids of files, each with the number of jobs that take it. */
type Left = Map<string, number>;
/**
 * What this program sent for each job or batch that it started, apart from what went inside the call: the API does not
 * count that as a part of the job, so it would stay. An entry without files says that there is nothing of that kind.
 */
const sentFor = new Map<string, Left>();
let remembered = 0;

const forget = (id: string): void => {
  const sent = sentFor.get(id);
  if (!sent) return;
  sentFor.delete(id);
  remembered -= sent.size + 1;
};

/** How many jobs of a batch take a file. One that stands beside `files` and `jobs` is for all of them. */
const jobsOf = (spots: readonly string[]): number => {
  const jobs = new Set(spots.map((spot) => spot.match(/^(files|jobs)\[\d+\]/)?.[0]));
  return jobs.has(undefined) ? Number.POSITIVE_INFINITY : jobs.size;
};

export const remember = (id: string, sent: Sent): void =>
  keep(id, new Map([...sent].map(([file, spots]) => [file, jobsOf(spots)])));

const keep = (id: string, sent: Left): void => {
  forget(id);
  sentFor.set(id, sent);
  remembered += sent.size + 1;
  for (const oldest of sentFor.keys()) {
    if (remembered <= MOST_REMEMBERED || oldest === id) break;
    forget(oldest);
  }
};

/** Deletes them, a few at a time. What is gone already is as good. */
const remove = (
  client: Transport,
  kind: "jobs" | "batches" | "files",
  ids: readonly string[],
  options: RequestOptions,
): Promise<void> =>
  forEach(ids, options.signal, async (id, signal) => {
    try {
      const call = { method: "DELETE", path: `/v1/${kind}/${segment(id)}`, patient: true };
      await client.json(call, { ...options, signal });
    } catch (error) {
      if (!(error instanceof NotFoundError)) throw error;
    }
  });

/** All files that a job made. The job itself shows only the first ones. */
const outputsOf = async (
  client: Transport,
  job: Schemas["Job"],
  options: RequestOptions,
): Promise<Schemas["FileObject"][]> => {
  // A job that the caller got before its end shows no files, and may have some by now.
  if (job.status === "succeeded" && job.outputs.length >= job.output_count) return job.outputs;
  const all: Schemas["FileObject"][] = [];
  for await (const file of new Jobs(client).outputs(job.id, {}, options)) all.push(file);
  return all;
};
/** Something beside the result, such as the text of `ocr-pdf`. No download of a job or a batch has it. */
const isExtra = ({ label }: Schemas["FileObject"]): boolean => label !== null;

const tell = (text: string): void => console.warn(`Novitora: ${text}`);

/** The files that this program sent for a job and that no other job of its batch still takes. */
const inputsOf = (job: Schemas["Job"]): string[] => {
  const own = sentFor.get(job.id);
  if (own) return [...own.keys()];
  const shared = job.batch_id ? sentFor.get(job.batch_id) : undefined;
  if (!shared) return [];
  const free: string[] = [];
  for (const id of new Set(job.inputs.map((file) => file.id))) {
    const left = shared.get(id);
    if (left === undefined) continue;
    shared.set(id, left - 1);
    if (left <= 1) free.push(id);
  }
  // So that its share is given back once, also when the same job is saved twice.
  keep(job.id, new Map(free.map((id) => [id, 1])));
  return free;
};

/**
 * Deletes what was saved, and all that the API holds because of it: the job with its results, and what the library sent
 * for it. What the caller sent or named by its id stays. When something of the job was not saved, only what was saved
 * goes, and one line says so.
 */
export const deleteSaved = async (client: Transport, thing: Thing, options: RequestOptions): Promise<void> => {
  if (isBatch(thing)) {
    for await (const job of new Jobs(client).list({ batch_id: thing.id, status: "succeeded" }, options)) {
      if (!(await outputsOf(client, job, options)).some(isExtra)) continue;
      tell(
        `nothing of the batch ${thing.id} was deleted, because its ZIP does not have the extra files of its jobs. ` +
          "Save those from `jobs.outputs(id)`, and then use `batches.delete(id)`.",
      );
      return;
    }
    const sent = sentFor.get(thing.id);
    await remove(client, "batches", [thing.id], options);
    await remove(client, "files", [...(sent?.keys() ?? [])], options);
    remember(thing.id, new Map());
    if (!sent) tellAboutOthers(thing.id);
    return;
  }

  if (!isJob(thing)) {
    await remove(client, "files", [thing.id], options);
    tell(`${thing.id} was deleted. Its job stays, with its other files: \`jobs.delete(id)\` deletes all of it.`);
    return;
  }

  const outputs = await outputsOf(client, thing, options);
  const others = outputs.filter(isExtra).length;
  if (others > 0) {
    const saved = outputs.filter((file) => !isExtra(file)).map(({ id }) => id);
    await remove(client, "files", saved, options);
    tell(
      `the job ${thing.id} stays, because it has ${others} more ${others === 1 ? "file" : "files"} that you did not save: ` +
        "`jobs.outputs(id)` has them. What you saved was deleted.",
    );
    return;
  }
  const isKnown = sentFor.has(thing.id) || (thing.batch_id && sentFor.has(thing.batch_id));
  await remove(client, "jobs", [thing.id], options);
  await remove(client, "files", inputsOf(thing), options);
  remember(thing.id, new Map());
  if (!isKnown && thing.input_count > 0) tellAboutOthers(thing.id);
};

/** Only the program that started a job knows which of its files the library sent. */
const tellAboutOthers = (id: string): void =>
  tell(
    `${id} was deleted. This program did not start it, so files that were sent for it on their own stay until their ` +
      "time is over, or until `files.delete(id)`.",
  );

/** Says that the file is safe, although not all went well. */
export const notDeleted = (target: string, thing: Thing, cause: unknown): NovitoraError => {
  const words = `The result is saved as ${target}, but what our servers have of ${thing.id} is not deleted`;
  return about(
    thing,
    cause instanceof AbortError
      ? new AbortError(`${words}, or not all of it.`)
      : new NovitoraError(`${words}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause }),
  );
};
