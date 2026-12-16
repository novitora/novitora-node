// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { NovitoraError } from "./errors.js";

/**
 * What `convert()` accepts as the file:
 * - a path on disk (Node.js, Bun and Deno), read lazily without loading it into memory first;
 * - a `File` or `Blob` (browsers, Node.js 20+);
 * - bytes: `Uint8Array` (a Node.js `Buffer` is one) or `ArrayBuffer`;
 * - a `Response` from `fetch()`.
 *
 * Bytes, a `Blob` and a `Response` carry no file name, so pass `filename` (or `from`) with them.
 */
export type Uploadable = string | URL | Blob | Uint8Array | ArrayBuffer | Response;

export interface PreparedUpload {
  blob: Blob;
  filename: string;
}

const basename = (path: string): string => path.split(/[\\/]/).pop() || "file";

/** The lower-case extension of a file name without the dot, or undefined when it has none. */
export const extensionOf = (filename: string): string | undefined => {
  const name = basename(filename);
  const dot = name.lastIndexOf(".");
  return dot > 0 && dot < name.length - 1 ? name.slice(dot + 1).toLowerCase() : undefined;
};

const openPath = async (path: string): Promise<Blob> => {
  let fs: typeof import("node:fs");
  try {
    fs = await import("node:fs");
  } catch {
    throw new NovitoraError(
      "A file path needs a runtime with a file system (Node.js, Bun or Deno); pass a Blob or bytes instead.",
    );
  }
  if (typeof fs.openAsBlob === "function") return fs.openAsBlob(path);
  const { readFile } = await import("node:fs/promises");
  return new Blob([await readFile(path)]);
};

export const prepareUpload = async (file: Uploadable, filename?: string): Promise<PreparedUpload> => {
  if (typeof file === "string" || file instanceof URL) {
    if (file instanceof URL && file.protocol !== "file:") {
      throw new NovitoraError("Pass a file:// URL, a path, or bytes; use `fileUrl` for an http(s) address.");
    }
    const path = typeof file === "string" ? file : (await import("node:url")).fileURLToPath(file);
    return { blob: await openPath(path), filename: filename ?? basename(path) };
  }
  if (typeof Response !== "undefined" && file instanceof Response) {
    if (!file.ok) throw new NovitoraError(`The Response to upload has status ${file.status}.`);
    const fromUrl = file.url ? basename(new URL(file.url).pathname) : undefined;
    return { blob: await file.blob(), filename: filename ?? fromUrl ?? "file" };
  }
  if (typeof File !== "undefined" && file instanceof File) {
    return { blob: file, filename: filename ?? (file.name || "file") };
  }
  if (file instanceof Blob) return { blob: file, filename: filename ?? "file" };
  if (file instanceof ArrayBuffer || ArrayBuffer.isView(file)) {
    const bytes =
      file instanceof ArrayBuffer
        ? new Uint8Array(file)
        : new Uint8Array(file.buffer, file.byteOffset, file.byteLength);
    return { blob: new Blob([bytes as Uint8Array<ArrayBuffer>]), filename: filename ?? "file" };
  }
  throw new NovitoraError("Unsupported file: pass a path, a File or Blob, a Uint8Array or ArrayBuffer, or a Response.");
};
