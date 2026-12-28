// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { randomBytes } from "node:crypto";
import { createWriteStream, openAsBlob } from "node:fs";
import { mkdir, rename, rm, stat } from "node:fs/promises";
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

const openPath = async (path: string): Promise<Blob> => {
  // Asked first, because Bun opens a file that is not there, and Node.js opens a folder.
  const { size, isFile } = await stat(path).then((info) => ({ size: info.size, isFile: info.isFile() }));
  if (!isFile) throw new NovitoraError(`${JSON.stringify(path)} is not a file, perhaps a folder.`);
  const blob = await openAsBlob(path);
  // Older versions of Node.js count only to 4 GiB, and would send the first few bytes of a bigger file.
  if (size >= FOUR_GIB && blob.size !== size) {
    throw new NovitoraError(`${JSON.stringify(path)} has ${size} bytes, too many for this version of Node.js to read.`);
  }
  return blob;
};

/** A file on this machine, for any field that takes a file. It is read piece by piece while it is sent. */
export const fromPath = (path: string | URL, options: { name?: string } = {}): LazyFile => {
  checkNames(options, { name: true });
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
    await pipeline(source, createWriteStream(partial, { flags: "wx" }));
    await rename(partial, target);
  } catch (error) {
    await download.stream.cancel().catch(() => {}); // when nothing has read it yet; otherwise it is closed already
    await rm(partial, { force: true });
    throw error;
  }
  return target;
};
