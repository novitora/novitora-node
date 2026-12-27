// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { AbortError, APIError, NovitoraError } from "./errors.js";
import type { components } from "./generated/openapi.js";
import { type RequestOptions, type Transport, uploadKey } from "./transport.js";

type FileObject = components["schemas"]["FileObject"];

/** A file that is opened only when it is sent, such as one from `fromPath()`. */
export interface LazyFile {
  readonly name: string;
  blob(): Promise<Blob>;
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
const ONE_REQUEST = 20 * 1024 * 1024;
/** Parts sent at the same time, over all files of one run, and over all runs of a client too. With more of them on a
 * slow line, each would be so slow that it runs into its time limit. */
const AT_ONCE = 4;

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
    if (!value.ok) throw new NovitoraError(`The Response in \`${field}\` has the status ${value.status}.`);
    let name = "file";
    try {
      name = lastPart(decodeURIComponent(new URL(value.url).pathname));
    } catch {
      // A Response made by hand has no address, so no name either.
    }
    return { blob: await value.blob(), name };
  }
  if (typeof value === "object" && value !== null && typeof (value as LazyFile).blob === "function") {
    const file = value as LazyFile;
    return { blob: await file.blob(), name: isText(file.name) && file.name ? lastPart(file.name) : "file" };
  }
  // Only `files.upload()` comes here with something else.
  throw new NovitoraError('files.upload() takes a file: a Blob, bytes, a Response, or fromPath("…").');
};

export interface OpenedFile {
  blob: Blob;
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
    const type = /^[\w.+-]+\/[\w.+-]+$/.test(value.blob.type) ? value.blob.type : "application/octet-stream";
    const start = `${head}; filename="${quoted(value.name)}"\r\nContent-Type: ${type}\r\n\r\n`;
    pieces.push(new Blob([start]), value.blob, new Blob(["\r\n"]));
  }
  pieces.push(new Blob([`--${boundary}--\r\n`]));
  const form = (parts: BlobPart[]) => new Blob(parts, { type: `multipart/form-data; boundary=${boundary}` });
  const whole = form(pieces);
  if (whole.size === pieces.reduce((sum, { size }) => sum + size, 0)) return whole;
  // Bun leaves a file from the disk out of a Blob that is made of several, so there the bytes are read first.
  return form(await Promise.all(pieces.map((piece) => piece.arrayBuffer())));
};

/** Sends a file and gives it back as the API sees it. With the same key a repeat goes on where the first one stopped. */
export const sendFile = async (
  client: Transport,
  file: OpenedFile,
  key: string,
  limit: Limiter,
  options: RequestOptions,
): Promise<FileObject> => {
  const { blob, name } = file;
  const own: RequestOptions = { ...options, idempotencyKey: key };
  if (blob.size <= ONE_REQUEST) {
    const body = await formOf([["file", file]]);
    const call = { method: "POST", path: "/v1/files", body, headers: { "content-type": body.type }, takesKey: true };
    return limit(() => client.json<FileObject>(call, own), options.signal);
  }

  const ask = () =>
    client.json<FileObject>(
      { method: "POST", path: "/v1/files/start-upload", json: { name, size: blob.size }, takesKey: true },
      own,
    );
  let uploaded = await ask();
  // The addresses work for about an hour. On a slow line they can end before the last part went: then ask for new ones.
  for (let round = 1; uploaded.upload; round++) {
    const { parts, headers } = uploaded.upload;
    const missing = parts.filter((part) => !part.received);
    const stop = new AbortController();
    const signal = options.signal ? AbortSignal.any([options.signal, stop.signal]) : stop.signal;
    let expired = false;
    let failure: unknown;
    await Promise.all(
      missing.map(async (part) => {
        const body = blob.slice(part.offset, part.offset + part.size);
        const call = { method: "PUT", path: part.url, body, headers, auth: false };
        const put = async () => {
          if (expired) return;
          try {
            await client.json(call, { ...options, signal });
          } catch (error) {
            if (!(error instanceof APIError && error.status === 404)) throw error;
            // What has begun goes on: the API looks at an address only when a part begins.
            expired = true;
          }
        };
        try {
          await limit(put, signal);
        } catch (error) {
          failure ??= error;
          stop.abort();
        }
      }),
    );
    if (failure !== undefined && !expired) throw failure;
    if (!expired) return client.json<FileObject>({ method: "GET", path: `/v1/files/${uploaded.id}` }, options);
    if (round >= 5)
      throw new NovitoraError("The addresses for this upload ran out again and again: the connection is too slow.");
    uploaded = await ask();
  }
  return uploaded;
};

/** What a start sends: a form that holds the files, or JSON that names them. */
export type StartBody = { body: Blob } | { json: Record<string, unknown> };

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
  // Everything is looked at before anything is sent, so a slip fails at once and costs nothing.
  const json: Record<string, unknown> = {};
  const local: { field: string; place: number; value: unknown; put: (id: string) => void }[] = [];
  let named = 0;
  const look = (value: unknown, field: string, place: number, put: (id: string) => void): unknown => {
    const wantsFile = field === "file" || field === "files" || field === "subtitles";
    if ((typeof value !== "object" && !(wantsFile && isText(value) && value)) || value === null) return value;
    const reference = referenceOf(value, field);
    if (reference !== undefined) {
      named++;
      return reference;
    }
    if (!isFile(value)) {
      if (wantsFile)
        throw new NovitoraError(
          `\`${field}\` is no file: give a link, an id, a job, a Blob, bytes, a Response, or fromPath("…").`,
        );
      return value; // an option that is an object, of a tool newer than this library
    }
    local.push({ field, place, value, put });
    return undefined;
  };
  for (const [field, value] of Object.entries(input)) {
    if (Array.isArray(value)) {
      const list: unknown[] = [];
      json[field] = list;
      value.forEach((one, place) => {
        list[place] = look(one, field, place, (id) => {
          list[place] = id;
        });
      });
    } else {
      json[field] = look(value, field, 0, (id) => {
        json[field] = id;
      });
    }
  }
  if (local.length === 0) return { json };

  const files = await Promise.all(local.map(async (one) => ({ ...one, opened: await openFile(one.value, one.field) })));
  const size = files.reduce((sum, { opened }) => sum + opened.blob.size, 0);
  if (named === 0 && size <= ONE_REQUEST) {
    const fields: [string, string | OpenedFile][] = [];
    for (const [field, value] of Object.entries(json)) {
      const here = files.filter((one) => one.field === field);
      if (here.length > 0) for (const { opened } of here) fields.push([field, opened]);
      else if (value !== undefined && value !== null) {
        fields.push([field, typeof value === "object" ? JSON.stringify(value) : String(value)]);
      }
    }
    return { body: await formOf(fields) };
  }

  const stop = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, stop.signal]) : stop.signal;
  let failure: unknown;
  await Promise.all(
    files.map(async ({ field, place, opened, put }) => {
      try {
        const own = { ...options, signal };
        put((await sendFile(client, opened, await uploadKey(key, field, place), limit, own)).id);
      } catch (error) {
        failure ??= error;
        stop.abort();
      }
    }),
  );
  if (failure !== undefined) throw failure;
  return { json };
};
