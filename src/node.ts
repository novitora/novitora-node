// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { randomBytes } from "node:crypto";
import { createWriteStream, openAsBlob } from "node:fs";
import { access, chmod, constants, mkdir, open, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { fileURLToPath } from "node:url";
import type { Download } from "./download.js";
import { NovitoraError } from "./errors.js";
import type { LazyFile } from "./files.js";
import { nodeFetch } from "./node-fetch.js";
import { checkNames } from "./options.js";
import { runtime } from "./runtime.js";

// The library itself has nothing of Node.js in it, so a web page can load it. This entry adds what needs a disk, and a
// connection that uses the system's proxy and certificates.
runtime.fetch = nodeFetch;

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

/** Finds out what it is, and whether it can be read, before anything is sent. */
const openPath = async (path: string): Promise<Blob> => {
  try {
    // Asked first, because Bun opens a file that is not there, and Node.js opens a folder.
    const info = await stat(path);
    if (!info.isFile()) throw new NovitoraError(`${JSON.stringify(path)} is not a file, perhaps a folder.`);
    // Opening it always would take one of the few files that a program may have open. So only when the system says no,
    // and on Windows, which has more of them and does not say it.
    if (process.platform === "win32") await tryToOpen(path);
    else await access(path, constants.R_OK).catch(() => tryToOpen(path));
    const blob = await openAsBlob(path);
    // Older versions of Node.js count only to 4 GiB, and would send the first few bytes of a bigger file.
    if (info.size >= FOUR_GIB && blob.size !== info.size) {
      const what = `${JSON.stringify(path)} has ${info.size} bytes`;
      throw new NovitoraError(`${what}, too many for this version of Node.js to read.`);
    }
    return blob;
  } catch (error) {
    throw aboutFile(`The file ${resolve(path)} cannot be read`, error);
  }
};

/** A file on this machine, for any field that takes a file. It is read piece by piece while it is sent. */
export const fromPath = (path: string | URL, options: { name?: string } = {}): LazyFile => {
  checkNames(options, { name: true });
  if (typeof path !== "string" && !(path instanceof URL)) throw new NovitoraError("fromPath() takes a path.");
  const place = path instanceof URL ? fileURLToPath(path) : path;
  return { name: options.name ?? basename(place), blob: () => openPath(place), check: () => openPath(place) };
};

/**
 * Saves a result, and gives the path it was saved to. `path` is a file, or a folder when it ends with `/` or is one
 * already: there the result keeps its own name. Missing folders are made, and a file of the same name is replaced. Until
 * the last byte is here nothing stands at that path, so a broken download leaves no half a file.
 */
export const save = async (result: Download | Promise<Download>, path: string): Promise<string> => {
  const download = await result;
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
  const partial = join(dirname(target), `.novitora-${randomBytes(6).toString("hex")}.part`);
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
    const source = Readable.fromWeb(download.stream as unknown as NodeReadableStream);
    // What only its owner could read stays so, from the first byte on.
    const mode = there && there.mode & 0o777;
    await pipeline(source, createWriteStream(partial, { flags: "wx", ...(mode === undefined ? {} : { mode }) }));
    if (mode !== undefined) await chmod(partial, mode);
    await rename(partial, target);
  } catch (error) {
    await download.stream.cancel().catch(() => {}); // when nothing has read it yet; otherwise it is closed already
    await rm(partial, { force: true }).catch(() => {});
    throw aboutFile(`The result cannot be saved as ${target}`, error);
  }
  return target;
};
