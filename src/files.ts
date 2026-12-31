// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { contentDigest, hasChecksum, hexSha256, matchesFile, sha256OfBlob } from "./checksum.js";
import { oneLine } from "./clean.js";
import { AbortError, APIError, InvalidRequestError, NovitoraError } from "./errors.js";
import type { components } from "./generated/openapi.js";
import { endsAs } from "./last-calls.js";
import {
  jsonOf,
  pauseBefore,
  type RequestOptions,
  segment,
  sleep,
  TRIES,
  type Transport,
  uploadKey,
} from "./transport.js";
import { workOf } from "./watch.js";

type FileObject = components["schemas"]["FileObject"];

/** A file that is opened only when it is sent, such as one from `fromPath()`. */
export interface LazyFile {
  readonly name: string;
  blob(): Promise<Blob>;
  /** Fails when the file cannot be opened. A batch asks for this first, before it sends any of its files. */
  check?(): Promise<unknown>;
}

/**
 * What a field takes that wants a file:
 *
 * - **text:** a link (`https://…`), the id of a file (`file_…`) or of a job (`job_…`), or `data:…;base64,…`;
 * - **a job or a file** as the API gave it, so the result of one tool goes straight into the next;
 * - **the file itself:** a `File` or `Blob`, bytes, a `fetch` `Response`, or in Node.js `fromPath("invoice.docx")`.
 *
 * Text is never a path on the disk. So an address that somebody else gives you can never make your server send one
 * of its own files.
 */
export type FileInput = string | { readonly id: string } | Blob | Uint8Array | ArrayBuffer | Response | LazyFile;

const REFERENCE = /^(https?:\/\/|data:|[a-z]+_[A-Za-z0-9]+$)/i;
/** Files up to this size go through the API in one request, bigger ones in parts. It never changes: a repeat with the
 * same key has to be the same request, also from a newer version of this library. */
export const ONE_REQUEST = 20 * 1024 * 1024;
/** Parts sent at the same time, over all files of one run, and over all runs of a client too. With more of them on a
 * slow line, each would be so slow that it runs into its time limit. */
const AT_ONCE = 4;
/** What a batch takes. It only keeps somebody from sending thousands of files for a batch that is then refused. */
const MOST_JOBS = 1000;

export type Limiter = <T>(work: () => Promise<T>, signal?: AbortSignal) => Promise<T>;

/** Lets a few things run at the same time and the rest wait, until it is their turn or `signal` stops them. */
const limiter = (places: number): Limiter => {
  let free = places;
  const waiting = new Set<() => void>();
  return async (work, signal) => {
    if (signal?.aborted) throw new AbortError();
    if (free > 0) free--;
    else {
      await new Promise<void>((resolve, reject) => {
        const go = () => {
          signal?.removeEventListener("abort", stop);
          resolve();
        };
        const stop = () => {
          waiting.delete(go);
          reject(new AbortError());
        };
        waiting.add(go);
        signal?.addEventListener("abort", stop, { once: true });
      });
    }
    try {
      return await work();
    } finally {
      const [next] = waiting;
      if (next) {
        waiting.delete(next);
        next();
      } else free++;
    }
  };
};

/** The limit of a client, or with that one given the limit of one run. A run asks for a few places at a time, so a big
 * upload does not keep the small ones of other runs waiting until its end. */
export const uploadLimiter = (all?: Limiter): Limiter => {
  const own = limiter(AT_ONCE);
  return all ? (work, signal) => own(() => all(work, signal), signal) : own;
};

const isText = (value: unknown): value is string => typeof value === "string";

/** The text for a field, or undefined when the bytes have to be sent. */
export const referenceOf = (value: unknown, field: string): string | undefined => {
  if (isText(value)) {
    if (REFERENCE.test(value)) return value;
    // Without the text itself: it can be a link with a secret in it, or what stands in somebody's file.
    throw new NovitoraError(
      `\`${field}\` is a text, but neither a link nor an id. A link starts with https://. ` +
        'For a file on your disk use fromPath("…") from "@novitora/sdk/node".',
    );
  }
  if (typeof value !== "object" || value === null || value instanceof Blob) return undefined;
  const { id } = value as { id?: unknown };
  return isText(id) && /^[a-z]+_[A-Za-z0-9]+$/.test(id) ? id : undefined;
};

const isFile = (value: string | object): boolean =>
  value instanceof Blob ||
  value instanceof ArrayBuffer ||
  ArrayBuffer.isView(value) ||
  typeof (value as LazyFile).blob === "function";

const lastPart = (path: string): string => path.split(/[\\/]/).pop() || "file";

/** What `fetch` got when it did not get the file is no file. */
const checkAnswer = (value: unknown, field: string): void => {
  if (typeof Response === "undefined" || !(value instanceof Response)) return;
  if (!value.ok) throw new NovitoraError(`The Response in \`${field}\` has the status ${value.status}.`);
  if (value.bodyUsed) throw new NovitoraError(`The Response in \`${field}\` was read already.`);
};

/** The bytes of a file, with its name. They are read only when they are sent. */
export const openFile = async (value: unknown, field: string): Promise<OpenedFile> => {
  if (value instanceof Blob) {
    const { name } = value as { name?: unknown };
    return { blob: value, name: isText(name) && name ? lastPart(name) : "file" };
  }
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
    return { blob: new Blob([value as Uint8Array<ArrayBuffer>]), name: "file" };
  }
  if (typeof Response !== "undefined" && value instanceof Response) {
    checkAnswer(value, field);
    let name = "file";
    try {
      name = lastPart(decodeURIComponent(new URL(value.url).pathname));
    } catch {
      // A Response made by hand has no address, so no name either.
    }
    return { blob: await value.blob(), name };
  }
  if (typeof value === "object" && value !== null && typeof (value as LazyFile).blob === "function") {
    const file = value as LazyFile & { [OPEN]?: () => Promise<Pieces> };
    return {
      blob: await (file[OPEN] ? file[OPEN]() : file.blob()),
      name: isText(file.name) && file.name ? lastPart(file.name) : "file",
    };
  }
  // Only `files.upload()` comes here with something else.
  throw new NovitoraError('files.upload() takes a file: a Blob, bytes, a Response, or fromPath("…").');
};

/** The bytes of a file, taken piece by piece. A Blob is one. */
export interface Pieces {
  readonly size: number;
  slice(start: number, end: number): Blob | Promise<Blob>;
}

/** Opens a file of `fromPath()` to send it. The same symbol for `import` and for `require`. */
export const OPEN = Symbol.for("novitora.open");

export interface OpenedFile {
  /** Up to `ONE_REQUEST` always a real Blob. */
  blob: Pieces;
  name: string;
}

/** A form as a Blob: its length is known before it is sent, and it can be sent again. */
export const formOf = async (fields: [name: string, value: string | OpenedFile][]): Promise<Blob> => {
  const boundary = `novitora-${crypto.randomUUID()}`;
  const quoted = (text: string) => text.replace(/["\r\n]/g, (character) => encodeURIComponent(character));
  const pieces: Blob[] = [];
  for (const [field, value] of fields) {
    const head = `--${boundary}\r\nContent-Disposition: form-data; name="${quoted(field)}"`;
    if (isText(value)) {
      pieces.push(new Blob([`${head}\r\n\r\n${value}\r\n`]));
      continue;
    }
    const blob = value.blob as Blob;
    const type = /^[\w.+-]+\/[\w.+-]+$/.test(blob.type) ? blob.type : "application/octet-stream";
    const start = `${head}; filename="${quoted(value.name)}"\r\nContent-Type: ${type}\r\n\r\n`;
    pieces.push(new Blob([start]), blob, new Blob(["\r\n"]));
  }
  pieces.push(new Blob([`--${boundary}--\r\n`]));
  const form = (parts: BlobPart[]) => new Blob(parts, { type: `multipart/form-data; boundary=${boundary}` });
  const whole = form(pieces);
  if (whole.size === pieces.reduce((sum, { size }) => sum + size, 0)) return whole;
  // Bun leaves a file from the disk out of a Blob that is made of several, so there the bytes are read first.
  return form(await Promise.all(pieces.map((piece) => piece.arrayBuffer())));
};

/** Does the work for all of them, a few at a time and in their order. The first one that fails stops the others. */
const forEach = async <T>(
  all: readonly T[],
  signal: AbortSignal | undefined,
  work: (one: T, signal: AbortSignal) => Promise<void>,
): Promise<void> => {
  const stop = new AbortController();
  const both = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
  let failure: unknown;
  const waiting = all.values();
  const worker = async (): Promise<void> => {
    for (const one of waiting) {
      if (stop.signal.aborted) return;
      try {
        await work(one, both);
      } catch (error) {
        failure ??= error;
        stop.abort();
      }
    }
  };
  await Promise.all(Array.from({ length: AT_ONCE }, worker));
  if (failure !== undefined) throw failure;
};

/** Parts that have to be read into memory go out two at a time, over all files: one can have 50 MB. */
const inMemory = limiter(2);

/** Sends a file and gives it back as the API sees it. With the same key a repeat goes on where the first one stopped. */
export const sendFile = async (
  client: Transport,
  file: OpenedFile,
  key: string,
  limit: Limiter,
  options: RequestOptions,
  patient = false,
): Promise<FileObject> => {
  const maxTries = client.repeats(options) ? TRIES : 1;
  if (file.blob.size <= ONE_REQUEST) {
    const whole = await sha256OfBlob(file.blob as Blob);
    const body = await formOf([["file", file]]);
    const headers = { "content-type": body.type };
    const call = { method: "POST", path: "/v1/files", body, headers, takesKey: true, patient, isStep: true };
    return client.calls.follow("upload", async () => {
      for (let attempt = 1; ; attempt++) {
        const own: RequestOptions = {
          ...options,
          idempotencyKey: attempt === 1 ? key : `sdk-${crypto.randomUUID()}`,
        };
        const uploaded = await limit(() => client.json<FileObject>(call, own), options.signal);
        if (matchesFile(uploaded, whole, null, file.blob.size)) return uploaded;
        if (attempt >= maxTries) {
          throw endsAs("damaged", new NovitoraError("The uploaded file did not match its checksum."));
        }
        await sleep(pauseBefore(attempt) as number, options.signal);
      }
    });
  }

  return client.calls.follow("upload", async () => {
    for (let attempt = 1; ; attempt++) {
      const own: RequestOptions = {
        ...options,
        idempotencyKey: attempt === 1 ? key : `sdk-${crypto.randomUUID()}`,
      };
      const { uploaded, digests, parts } = await sendParts(client, file, limit, own, patient);
      let matched = true;
      if (parts && hasChecksum(uploaded)) {
        for (const part of parts) {
          if (!digests.has(part.offset)) {
            const piece = await file.blob.slice(part.offset, part.offset + part.size);
            digests.set(part.offset, await sha256OfBlob(piece));
          }
        }
        const ordered = [...parts]
          .sort((a, b) => a.offset - b.offset)
          .map((part) => digests.get(part.offset) as Uint8Array);
        matched = matchesFile(
          uploaded,
          ordered.length === 1 ? (ordered[0] as Uint8Array) : null,
          ordered,
          file.blob.size,
        );
      } else if (hexSha256(uploaded.sha256) !== null) {
        const whole = await sha256OfBlob(await file.blob.slice(0, file.blob.size));
        matched = matchesFile(uploaded, whole, null, file.blob.size);
      } else {
        matched = matchesFile(uploaded, null, null, file.blob.size);
      }
      if (!matched) {
        if (attempt >= maxTries) {
          throw endsAs("damaged", new NovitoraError("The uploaded file did not match its checksum."));
        }
        await sleep(pauseBefore(attempt) as number, options.signal);
        continue;
      }
      return uploaded;
    }
  });
};

type UploadParts = NonNullable<FileObject["upload"]>["parts"];

/** Sends a big file in parts, straight to where it is stored. */
const sendParts = async (
  client: Transport,
  { blob, name }: OpenedFile,
  limit: Limiter,
  own: RequestOptions,
  patient: boolean,
): Promise<{ uploaded: FileObject; digests: Map<number, Uint8Array>; parts: UploadParts | undefined }> => {
  const { idempotencyKey: _, ...options } = own;
  const start = { method: "POST", path: "/v1/files/start-upload", json: { name, size: blob.size }, takesKey: true };
  const ask = () => client.json<FileObject>({ ...start, patient, isStep: true }, own);
  let uploaded = await ask();
  const { id } = uploaded;
  const tell = (bytes: number) => workOf(options)?.progress("upload", bytes, blob.size, id);
  const digests = new Map<number, Uint8Array>();
  let lastParts: UploadParts | undefined;
  // The addresses work for about an hour. On a slow line they can end before the last part went: then ask for new ones.
  for (let round = 1; uploaded.upload; round++) {
    const { parts, headers } = uploaded.upload;
    lastParts = parts;
    const missing = parts.filter((part) => !part.received);
    let there = blob.size - missing.reduce((sum, { size }) => sum + size, 0);
    tell(there); // more than 0 when an earlier try has sent some of them
    const stop = new AbortController();
    const signal = options.signal ? AbortSignal.any([options.signal, stop.signal]) : stop.signal;
    let expired = false;
    let failure: unknown;
    await Promise.all(
      missing.map(async (part) => {
        const put = async () => {
          if (expired) return;
          // Taken only now, when it is its turn: a piece can be in memory.
          const body = await blob.slice(part.offset, part.offset + part.size);
          const digest = await sha256OfBlob(body);
          digests.set(part.offset, digest);
          const call = {
            method: "PUT",
            path: client.link(part.url),
            body,
            headers: { ...headers, "content-digest": contentDigest(digest) },
            auth: false,
            patient,
            isStep: true,
          };
          try {
            await client.json(call, { ...options, signal });
            there += part.size;
            tell(there);
          } catch (error) {
            if (!(error instanceof APIError && error.status === 404)) throw error;
            // What has begun goes on: the API looks at an address only when a part begins.
            expired = true;
          }
        };
        try {
          await (blob instanceof Blob ? limit(put, signal) : inMemory(() => limit(put, signal), signal));
        } catch (error) {
          failure ??= error;
          stop.abort();
        }
      }),
    );
    if (failure !== undefined && !expired) throw failure;
    if (!expired) {
      const look = { method: "GET", path: `/v1/files/${segment(uploaded.id)}`, patient, isStep: true };
      return { uploaded: await client.json<FileObject>(look, options), digests, parts: lastParts };
    }
    if (round >= 5)
      throw endsAs(
        "late",
        new NovitoraError("The addresses for this upload ran out again and again: the connection is too slow."),
      );
    uploaded = await ask();
  }
  return { uploaded, digests, parts: lastParts };
};

/** What a start sends: a form that holds the files, or JSON that names them. */
export type StartBody = { body: Blob } | { json: Record<string, unknown> };

/** A file of the caller's, and where its id goes. */
interface Local {
  field: string;
  place: number;
  /** Where it stands, for an error: `files[17]`. */
  spot: string;
  value: unknown;
  put: (id: string) => void;
}

/**
 * Finds the files in a tool's input. Everything is looked at before anything is sent, so a slip fails at once and costs
 * nothing. `entry` says which one of a batch's `jobs` it is: `jobs[3].`.
 */
const lookAt = (input: object, entry = ""): { json: Record<string, unknown>; local: Local[]; named: number } => {
  const json: Record<string, unknown> = {};
  const local: Local[] = [];
  let named = 0;
  const look = (value: unknown, name: string, place: number, isMany: boolean, put: (id: string) => void): unknown => {
    const wantsFile = name === "file" || name === "files" || name === "subtitles";
    if ((typeof value !== "object" && !(wantsFile && isText(value) && value)) || value === null) return value;
    const field = `${entry}${name}`;
    const spot = isMany ? `${field}[${place}]` : field;
    const reference = referenceOf(value, spot);
    if (reference !== undefined) {
      named++;
      return reference;
    }
    if (!isFile(value)) {
      if (wantsFile)
        throw new NovitoraError(
          `\`${spot}\` is no file: give a link, an id, a job, a Blob, bytes, a Response, or fromPath("…").`,
        );
      return value; // an option that is an object, of a tool newer than this library
    }
    local.push({ field, place, spot, value, put });
    return undefined;
  };
  for (const [name, value] of Object.entries(input)) {
    if (Array.isArray(value)) {
      const list: unknown[] = [];
      json[name] = list;
      value.forEach((one, place) => {
        list[place] = look(one, name, place, true, (id) => {
          list[place] = id;
        });
      });
    } else {
      json[name] = look(value, name, 0, false, (id) => {
        json[name] = id;
      });
    }
  }
  return { json, local, named };
};

/**
 * Turns a tool's input into what the start sends. Small files travel in the start itself, so deleting the job deletes
 * them too. Bigger ones, and files that stand beside links or ids, are sent first and named by their id.
 */
export const prepareInput = async (
  client: Transport,
  input: Record<string, unknown>,
  key: string,
  limit: Limiter,
  options: RequestOptions,
): Promise<StartBody> => {
  const { json, local, named } = lookAt(input);
  if (local.length === 0) return { json };

  const files = await Promise.all(local.map(async (one) => ({ ...one, opened: await openFile(one.value, one.field) })));
  const size = files.reduce((sum, { opened }) => sum + opened.blob.size, 0);
  if (named === 0 && size <= ONE_REQUEST) {
    const fields: [string, string | OpenedFile][] = [];
    for (const [field, value] of Object.entries(json)) {
      const here = files.filter((one) => one.field === field);
      if (here.length > 0) for (const { opened } of here) fields.push([field, opened]);
      else if (value !== undefined && value !== null) {
        fields.push([field, typeof value === "object" ? jsonOf(value) : String(value)]);
      }
    }
    return { body: await formOf(fields) };
  }

  await forEach(files, options.signal, async ({ field, place, opened, put }, signal) => {
    put((await sendFile(client, opened, await uploadKey(key, field, place), limit, { ...options, signal })).id);
  });
  return { json };
};

/** The bytes themselves, inside the call. An empty file cannot be sent on its own; so only its own job fails. */
const EMPTY = "data:application/octet-stream;base64,";

/**
 * Turns the input of a batch into the JSON that starts it. A batch takes no form, so every file of this side is sent
 * first and named by its id.
 */
export const prepareBatch = async (
  client: Transport,
  input: Record<string, unknown>,
  key: string,
  limit: Limiter,
  options: RequestOptions,
): Promise<Record<string, unknown>> => {
  const { jobs, ...beside } = input;
  const { json, local } = lookAt(beside);
  if (Array.isArray(jobs)) {
    json.jobs = jobs.map((job: unknown, place) => {
      if (typeof job !== "object" || job === null || Array.isArray(job) || isFile(job))
        throw new NovitoraError(
          `\`jobs[${place}]\` is not what one job takes, such as { file, to: "pdf" }. A list of files is \`files\`.`,
        );
      const entry = lookAt(job, `jobs[${place}].`);
      local.push(...entry.local);
      return entry.json;
    });
  } else if (jobs !== undefined) json.jobs = jobs;
  if (local.length === 0) return json;

  const most = Math.max(...[json.files, json.jobs].map((list) => (Array.isArray(list) ? list.length : 0)));
  if (most > MOST_JOBS) throw new NovitoraError(`A batch takes ${MOST_JOBS} files or jobs, and this one has ${most}.`);
  // One file can stand in many places, such as a film that becomes ten sizes. It is sent once.
  const files = new Map<unknown, Local[]>();
  for (const one of local) files.set(one.value, [...(files.get(one.value) ?? []), one]);
  const all = [...files.values()];
  await forEach(all, options.signal, async (places) => {
    const { spot, value } = places[0] as Local;
    checkAnswer(value, spot);
    await (value as LazyFile).check?.();
  });
  await forEach(all, options.signal, async (places, signal) => {
    const { field, place, spot, value } = places[0] as Local;
    const opened = await openFile(value, spot);
    let id = EMPTY;
    if (opened.blob.size > 0) {
      const own = { ...options, signal };
      const sending = sendFile(client, opened, await uploadKey(key, field, place), limit, own, true);
      id = (await sending.catch((error) => Promise.reject(at(spot, opened.name, error)))).id;
    }
    for (const { put } of places) put(id);
  });
  return json;
};

/** Says which of a thousand files it was, when the API refuses one. */
const at = (spot: string, name: string, error: unknown): unknown => {
  if (error instanceof InvalidRequestError) {
    error.message = oneLine(`${spot} (${name}): ${error.message}`);
    Object.assign(error, { param: spot });
  }
  return error;
};
