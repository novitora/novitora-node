// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { randomBytes } from "node:crypto";
import * as fs from "node:fs"; // all of it, because a name that Deno before 2.7 does not have would keep it from loading
import { access, chmod, constants, mkdir, open, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { fileURLToPath } from "node:url";
import { type Download, MANAGE, type ManagedDownload } from "./download.js";
import { AbortError, NovitoraError } from "./errors.js";
import { type LazyFile, ONE_REQUEST, OPEN, type Pieces } from "./files.js";
import { nodeReason, sendWithNode } from "./node-fetch.js";
import { nodeHasher } from "./node-hash.js";
import { nodeEvents } from "./node-log.js";
import { checkNames } from "./options.js";
import { inDeno, runtime } from "./runtime.js";
import { about, deleteSaved, notDeleted, type Origin, originOf, remember, type Thing } from "./then-delete.js";
import { orStopped, type RequestOptions, within } from "./transport.js";

// The library itself has nothing of Node.js in it, so a web page can load it. This entry adds what needs a disk, and a
// connection that uses the system's proxy and certificates.
sendWithNode();
runtime.events = nodeEvents;
runtime.hasher = nodeHasher;
runtime.remember = remember;
runtime.reason = nodeReason;

export * from "./index.js";
export { default } from "./index.js";

const FOUR_GIB = 2 ** 32;
const WHY: Record<string, string> = {
  ENOENT: "it is not there",
  EACCES: "permission denied",
  EPERM: "permission denied",
  EEXIST: "a file is in the way",
  ENOTDIR: "a file is in the way",
  ENOSPC: "the disk is full",
  EMFILE: "this program has too many files open",
};

/** What the system says about a file, as an error of ours. Its `code` stays, such as `ENOENT`. Others pass through. */
const aboutFile = (what: string, cause: unknown): unknown => {
  const { code } = (cause ?? {}) as { code?: unknown };
  if (cause instanceof NovitoraError || typeof code !== "string" || !/^E[A-Z0-9]+$/.test(code)) return cause;
  const why = WHY[code];
  return Object.assign(new NovitoraError(`${what}: ${why ? `${why} (${code})` : code}.`, { cause }), { code });
};

const tryToOpen = async (path: string): Promise<void> => (await open(path)).close();

/** Finds out what it is, and whether it can be read, before anything is sent. Then it is opened. */
const opened = async <T>(path: string, how: (info: fs.Stats) => Promise<T>): Promise<T> => {
  try {
    // Asked first, because Bun opens a file that is not there, and Node.js opens a folder.
    const info = await stat(path);
    if (!info.isFile()) throw new NovitoraError(`${JSON.stringify(path)} is not a file, perhaps a folder.`);
    // Opening it always would take one of the few files that a program may have open. So only when the system says no,
    // and on Windows, which has more of them and does not say it.
    if (process.platform === "win32") await tryToOpen(path);
    else await access(path, constants.R_OK).catch(() => tryToOpen(path));
    return await how(info);
  } catch (error) {
    throw aboutFile(`The file ${resolve(path)} cannot be read`, error);
  }
};

const openPath = (path: string): Promise<Blob> =>
  opened(path, async (info) => {
    const { size } = info;
    // Deno before 2.7 has no `openAsBlob`, and a later one has the whole file in memory for it. So there we read it.
    if (inDeno()) return piecesOf(path, info).slice(0, size);
    const blob = await fs.openAsBlob(path);
    // Older versions of Node.js count only to 4 GiB, and would send the first few bytes of a bigger file.
    if (size >= FOUR_GIB && blob.size !== size) {
      const what = `${JSON.stringify(path)} has ${size} bytes`;
      throw new NovitoraError(`${what}, too many for this version of Node.js to read.`);
    }
    return blob;
  });

/** The same to send it. What goes in parts is read part by part, where the runtime does not do that itself. */
const openToSend = async (path: string): Promise<Pieces> => {
  const file = inDeno() && (await opened(path, async (info) => piecesOf(path, info)));
  return file && file.size > ONE_REQUEST ? file : openPath(path);
};

const piecesOf = (path: string, { size, mtimeMs }: fs.Stats): Pieces => ({
  size,
  slice: async (start, end) => {
    try {
      const file = await open(path);
      try {
        // In small steps, because one big one would be in memory twice.
        const bytes = new Uint8Array(Math.min(1024 * 1024, end - start));
        const pieces: Blob[] = [];
        for (let at = start; at < end; ) {
          const { bytesRead } = await file.read(bytes, 0, Math.min(bytes.length, end - at), at);
          if (bytesRead === 0) break;
          pieces.push(new Blob([bytes.subarray(0, bytesRead)]));
          at += bytesRead;
        }
        const now = await file.stat();
        if (now.size !== size || now.mtimeMs !== mtimeMs)
          throw new NovitoraError(`${JSON.stringify(path)} was changed while it was being sent.`);
        return new Blob(pieces);
      } finally {
        await file.close();
      }
    } catch (error) {
      throw aboutFile(`The file ${resolve(path)} cannot be read`, error);
    }
  },
});

/** A file on this machine, for any field that takes a file. It is read piece by piece while it is sent. */
export const fromPath = (path: string | URL, options: { name?: string | undefined } = {}): LazyFile => {
  checkNames(options, { name: true });
  if (typeof path !== "string" && !(path instanceof URL)) throw new NovitoraError("fromPath() takes a path.");
  const place = path instanceof URL ? fileURLToPath(path) : path;
  const file = {
    name: options.name ?? basename(place),
    blob: () => openPath(place),
    check: async () => void (await openToSend(place)),
  };
  // Not in a log of it, and no name that somebody else's file could have too.
  return Object.defineProperty(file, OPEN, { value: () => openToSend(place) });
};

/** What `save()` needs of a result. */
type Saveable = Pick<Download, "name" | "size" | "stream" | "isZip">;

/**
 * Saves a result, and gives the path it was saved to. `path` is a file, or a folder when it ends with `/` or is one
 * already: there the result keeps its own name. Missing folders are made, and a file of the same name is replaced. Until
 * the last byte is here nothing stands at that path, so a broken download leaves no half a file.
 */
export const save = async (
  result: Saveable | Promise<Saveable>,
  path: string,
  options: SaveOptions = {},
): Promise<string> => {
  checkNames(options, { maxTotal: true, signal: true, thenDelete: true });
  return within(options, async ({ thenDelete = false, signal }) => {
    let origin = originOf(result);
    // It is stopped when this fails, and an error that nobody listens to ends the program.
    void Promise.resolve(result).catch(() => {});
    try {
      if (typeof thenDelete !== "boolean") throw new NovitoraError("`thenDelete` is true or false.");
      const download = await orStopped(result, signal);
      origin = originOf(download);
      const thing = origin?.thing as Thing | undefined; // all of it, now that the download is here
      if (thenDelete && !thing) throw new NovitoraError("`thenDelete` needs a result as `download()` gives it.");
      const target = await write(download, path, thenDelete ? origin : undefined, signal);
      if (!thenDelete || !origin || !thing) return target;
      try {
        // Without a length nobody can tell whether the last byte is here.
        if (origin.size === null) throw new NovitoraError("the server did not say how long the result is.");
        await deleteSaved(origin.client, thing, origin.client.asOne(signal ? { signal } : {}));
      } catch (error) {
        throw notDeleted(target, thing, error);
      }
      return target;
    } catch (error) {
      origin?.stop(signal?.reason); // nobody wants it any more
      if (signal?.aborted) origin?.watch?.end(error);
      throw about(origin?.thing, error);
    }
  });
};

export interface SaveOptions extends Pick<RequestOptions, "maxTotal" | "signal"> {
  /**
   * Deletes the job from our servers as soon as its result is whole and on the disk, and with it the files that the
   * library sent for it. Files that you sent or named by their id stay. When the job has a file that this did not save,
   * such as the text of `ocr-pdf`, only what was saved is deleted, and a line on the console says so.
   *
   * When the result is saved and cannot be deleted, you get an error that says so.
   */
  thenDelete?: boolean | undefined;
}

const write = async (
  download: Saveable,
  path: string,
  /** Given when no other copy is left afterwards. */
  origin: Origin | undefined,
  signal: AbortSignal | undefined,
): Promise<string> => {
  if (typeof path !== "string") {
    await download.stream.cancel().catch(() => {});
    throw new NovitoraError("save() takes a path.");
  }
  const isFolder =
    path.endsWith("/") ||
    path.endsWith(sep) ||
    (await stat(path).then(
      (info) => info.isDirectory(),
      () => false,
    ));
  const target = resolve(isFolder ? join(path, basename(download.name)) : path);
  let mode: number | undefined;
  try {
    if (download.isZip && !/\.zip$/i.test(target)) {
      throw new NovitoraError(
        "The result is several files, so it comes as a ZIP. End the path with .zip, or take the files one by one: " +
          "`jobs.outputs(id)` has those of a job, and `jobs.list({ batch_id })` the jobs of a batch.",
      );
    }
    const there = await stat(target).catch(() => undefined);
    // As root, the result would take the place of a device, such as /dev/null. A link to a file is replaced, never
    // followed: in a folder that others can write to, it could lead to any file of this user.
    if (there && !there.isFile()) throw new NovitoraError(`${JSON.stringify(target)} is not a file, perhaps a folder.`);
    await mkdir(dirname(target), { recursive: true });
    // What only its owner could read stays so, from the first byte on. On Windows a mode says only whether a file can be
    // written, and there the system lets nobody replace one that cannot.
    mode = there && process.platform !== "win32" ? there.mode & 0o777 : undefined;
  } catch (error) {
    await download.stream.cancel().catch(() => {});
    throw aboutFile(`The result cannot be saved as ${target}`, error);
  }
  const manager = (download as Partial<ManagedDownload>)[MANAGE];
  if (manager && !download.stream.locked) manager.claim();
  for (let current = download; ; ) {
    const partial = join(dirname(target), `.novitora-${randomBytes(6).toString("hex")}.part`);
    try {
      const source = Readable.fromWeb(current.stream as unknown as NodeReadableStream);
      const file = fs.createWriteStream(partial, { flags: "wx", ...(mode === undefined ? {} : { mode }) });
      await pipeline(source, file, signal ? { signal } : {});
      if (origin) {
        const { size } = await stat(partial);
        if (origin.size !== null && size !== origin.size)
          throw new NovitoraError(
            `Only ${size} of its ${origin.size} bytes were left, because the result was read before. Nothing is saved or deleted.`,
          );
        await toDisk(partial);
      }
      if (mode !== undefined) await chmod(partial, mode);
      await rename(partial, target);
      // The new name as well. Windows cannot do that for a folder.
      if (origin) await toDisk(dirname(target)).catch(() => {});
      return target;
    } catch (error) {
      await current.stream.cancel(signal?.reason).catch(() => {}); // when nothing has read it yet; otherwise it is closed already
      await rm(partial, { force: true }).catch(() => {});
      let failure = error;
      try {
        // It came damaged: from its beginning once more.
        const next = signal?.aborted ? undefined : await orStopped(manager?.retry(error), signal);
        if (next) {
          current = next;
          continue;
        }
      } catch (retryError) {
        failure = retryError;
      }
      if (signal?.aborted) failure = new AbortError();
      throw aboutFile(
        `The result cannot be saved as ${target}`,
        manager ? manager.finish(failure, signal?.reason) : failure,
      );
    }
  }
};

/** Waits until the bytes are on the disk itself, and not only in the memory of the system. */
const toDisk = async (path: string): Promise<void> => {
  // Windows wants the right to write for this. Elsewhere it is not needed, and a file can be there only to be read.
  const flags = process.platform === "win32" ? "r+" : "r";
  const file = await open(path, flags);
  try {
    await file.sync();
  } finally {
    await file.close();
  }
};
