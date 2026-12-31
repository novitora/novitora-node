// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { createHasher, hexOf, hexSha256, reprDigest } from "./checksum.js";
import { safeName } from "./clean.js";
import { AbortError, APIConnectionError, APIError, NovitoraError } from "./errors.js";
import type { components } from "./generated/openapi.js";
import { type Ending, endsAs } from "./last-calls.js";
import { type CallSpec, pauseBefore, type RequestOptions, segment, sleep, TRIES, type Transport } from "./transport.js";
import { Watch, workOf } from "./watch.js";

/** Errors that allow `save()` and whole-body readers to discard partial bytes and restart from byte 0. */
const restartable = new WeakSet<object>();

/** Internal hook so `save()` and whole-body readers can restart a damaged download from byte 0. */
export const MANAGE = Symbol.for("novitora.download.manage");

export interface DownloadManager {
  claim(): void;
  retry(error: unknown): Promise<Download | undefined>;
  finish(error: unknown): unknown;
}

export type ManagedDownload = Download & { [MANAGE]?: DownloadManager };

type Schemas = components["schemas"];
/** A job, a batch or a file, as the API gave it, or its id. */
export type DownloadSource = Schemas["Job"] | Schemas["Batch"] | Schemas["FileObject"] | string;

/** This long without a single byte, and the connection counts as broken. */
const SILENCE_MS = 60_000;
/** After this many bytes from one connection its break is a new one, with three tries of its own. */
const PROGRESS = 64 * 1024;

const nameIn = (header: string | null): string | undefined => {
  const encoded = header?.match(/filename\*\s*=\s*utf-8''([^;]+)/i)?.[1];
  if (encoded) {
    try {
      return decodeURIComponent(encoded.trim());
    } catch {
      // Broken encoding: the plain name is as good.
    }
  }
  return header?.match(/filename\s*=\s*"([^"]*)"/i)?.[1] ?? header?.match(/filename\s*=\s*([^;"]+)/i)?.[1]?.trim();
};

/** The most that can stand in a ZIP behind the list of its files: two short records, with a remark. */
const ZIP_END = 20 + 22 + 0xffff;
/** Whether a ZIP of `length` bytes with this `end` is whole. Its last record says where the list of its files stands. */
const isWholeZip = (end: Uint8Array, length: number): boolean => {
  const view = new DataView(end.buffer, end.byteOffset, end.length);
  for (let at = end.length - 22; at >= 0; at--) {
    if (view.getUint32(at, true) !== 0x06054b50 || at + 22 + view.getUint16(at + 20, true) !== end.length) continue;
    // When the places do not fit, it is the end of a ZIP that stands inside this one.
    const place = length - end.length + at;
    if (view.getUint32(at + 12, true) + view.getUint32(at + 16, true) === place) return true;
    // A big one (ZIP64) has two more records in between, of 56 and 20 bytes. The second says where the first is.
    if (at < 20 || view.getUint32(at - 20, true) !== 0x07064b50) continue;
    if (Number(view.getBigUint64(at - 12, true)) === place - 76) return true;
  }
  return false;
};

/** Reads a whole download, restarting from byte 0 when its checksum does not match. */
const readWhole = async <T>(first: Download, read: (current: Download) => Promise<T>): Promise<T> => {
  const manager = (first as ManagedDownload)[MANAGE];
  if (!manager || first.stream.locked) return read(first);
  manager.claim();
  for (let current = first; ; ) {
    try {
      return await read(current);
    } catch (error) {
      await current.stream.cancel().catch(() => {});
      const next = await manager.retry(error).catch((retryError) => {
        throw manager.finish(retryError);
      });
      if (next) {
        current = next;
        continue;
      }
      throw manager.finish(error);
    }
  }
};

/** A result on its way to you. Read it once: as a stream, as bytes or as text. */
export class Download {
  constructor(
    /** A plain file name, safe to save as it is. */
    readonly name: string,
    /** Bytes, or null when the server did not say. */
    readonly size: number | null,
    readonly contentType: string | null,
    /** The bytes as they come. When the connection breaks it goes on where it stopped. */
    readonly stream: ReadableStream<Uint8Array>,
    /** True for a ZIP with all files of a job that has several, or with all results of a batch. */
    readonly isZip: boolean = false,
  ) {}

  async blob(): Promise<Blob> {
    return readWhole(this, (current) =>
      new Response(current.stream, { headers: { "content-type": current.contentType ?? "" } }).blob(),
    );
  }

  async bytes(): Promise<Uint8Array> {
    return readWhole(this, async (current) => new Uint8Array(await new Response(current.stream).arrayBuffer()));
  }

  async text(): Promise<string> {
    return readWhole(this, (current) => new Response(current.stream).text());
  }
}

interface Place {
  call: CallSpec;
  /** Of a single file. Nobody knows the name and the size of a ZIP before it comes. */
  file: { name: string; size: number | null; sha256?: string | null } | undefined;
}

/** Where the bytes are: the link, or the API itself when there is none. */
const placeOf = async (
  client: Transport,
  source: DownloadSource,
  options: RequestOptions,
  origin: Origin,
): Promise<Place> => {
  if (typeof source !== "string" && typeof source?.id !== "string")
    throw new NovitoraError("download() takes a job, a batch or a file, or the id of one.");
  const id = typeof source === "string" ? source : source.id;
  const kind = id.startsWith("job_") ? "jobs" : id.startsWith("batch_") ? "batches" : "files";
  // An error can name a job of which only the id is known.
  const isRead = typeof source !== "string" && (kind === "files" || "status" in source);
  const thing: Exclude<DownloadSource, string> = isRead
    ? source
    : await client.json({ method: "GET", path: `/v1/${kind}/${segment(id)}`, isStep: true }, options);

  origin.thing = thing;
  if ("counts" in thing) {
    const batch = thing as Schemas["Batch"];
    // Without a link the API says why: the batch has not ended, or it has no ZIP.
    const call: CallSpec = batch.download_url
      ? { method: "GET", path: client.link(batch.download_url), auth: false }
      : { method: "GET", path: `/v1/batches/${segment(batch.id)}/content` };
    return { call, file: undefined };
  }
  const isJob = "outputs" in thing;
  if (isJob) {
    const job = thing as Schemas["Job"];
    if (job.status === "succeeded" && job.output_count === 0) {
      throw new NovitoraError(`The job ${job.id} made no file. What it found is in \`data\`.`);
    }
    const results = job.outputs.filter((file) => file.label === null);
    const call: CallSpec = job.download_url
      ? { method: "GET", path: client.link(job.download_url), auth: false }
      : { method: "GET", path: `/v1/jobs/${segment(job.id)}/content` };
    return { call, file: results.length === 1 ? results[0] : undefined };
  }
  const file = thing as Schemas["FileObject"];
  const call: CallSpec = file.url
    ? { method: "GET", path: client.link(file.url), auth: false }
    : { method: "GET", path: `/v1/files/${segment(file.id)}/content` };
  return { call, file };
};

/** A network can answer with a page of its own, to sign in or to say no. Saved as `report.pdf` it would pass for the result. */
const notTheResult = (why: string): NovitoraError => new NovitoraError(`This is not the result: ${why}.`);

/** What is being downloaded. Until it was read, only its id is known, and that is enough to wait for it. */
interface Origin {
  thing: { id: string };
  /** Of the download itself, once it is known where the bytes are. */
  watch?: Watch;
}
/**
 * Names the job or the batch on an error, so whoever catches it goes on with that and does not pay for it again. It has
 * the link to the result, which opens without a key: so a log of the error does not show it. And the download is over.
 */
const about = ({ thing, watch }: Origin, error: unknown): unknown => {
  watch?.end(error);
  const kind = /^(job|batch)_/.exec(thing?.id)?.[1] as "job" | "batch" | undefined;
  if (kind && error instanceof NovitoraError && !error[kind])
    Object.defineProperty(error, kind, { value: thing, enumerable: false });
  return error;
};

/** A download ends with the last of its bytes, not with the first. */
export const download = async (
  client: Transport,
  source: DownloadSource,
  options: RequestOptions,
): Promise<Download> => {
  const origin: Origin = { thing: typeof source === "string" ? { id: source } : source };
  const end = client.calls.begin("download");
  try {
    return await begin(client, source, options, origin, end);
  } catch (error) {
    end(error);
    throw about(origin, error);
  }
};

const begin = async (
  client: Transport,
  source: DownloadSource,
  options: RequestOptions,
  origin: Origin,
  end: Ending,
): Promise<Download> => {
  const { call, file } = await placeOf(client, source, options, origin);
  const watch = new Watch(options);
  origin.watch = watch;
  // Packed bytes would have other places than those a broken download asks for again.
  const plain = { ...call, watch, isStep: true, headers: { "accept-encoding": "identity" } };
  const maxFull = client.repeats(options) ? TRIES : 1;
  let fullTries = 1;
  let managed = false;

  const manager: DownloadManager = {
    claim() {
      managed = true;
    },
    async retry(error: unknown): Promise<Download | undefined> {
      if (typeof error !== "object" || error === null || !restartable.has(error) || fullTries >= maxFull) {
        return undefined;
      }
      const pause = pauseBefore(fullTries) as number;
      watch.again(error, pause);
      await sleep(pause, options.signal);
      fullTries++;
      return openAttempt();
    },
    finish(error: unknown): unknown {
      end(error);
      return about(origin, error);
    },
  };

  const openAttempt = async (): Promise<Download> => {
    let size = file?.size ?? null;
    let expectedSha = hexSha256(file?.sha256);
    const hasher = createHasher();
    let strong: string | null = null;
    let packed = false;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let received = 0;
    let since = 0; // where the connection that is open now began
    let tried = 1;
    let skip = 0;
    let isZip = false;
    const last: Uint8Array[] = []; // pieces of a ZIP, whose end says whether it is whole
    let kept = 0;
    const hasEnd = () => isZip;

    const ask = (from: number, mark: string | null, own = options, attempt = fullTries) =>
      client.send(
        from === 0
          ? { ...plain, attempt }
          : {
              ...plain,
              attempt,
              headers: { ...plain.headers, range: `bytes=${from}-`, ...(mark ? { "if-range": mark } : {}) },
            },
        own,
        async (response, opened, before) => {
          opened();
          tried = Math.max(tried, before); // the tries before the first byte count as well
          return response;
        },
      );

    /** Looks at an answer before any of its bytes count: is it the result, or the rest of what is here already? */
    const check = ({ status, headers }: Response): void => {
      if (status === 204) throw notTheResult("an empty answer came");
      const tag = headers.get("etag");
      const headerSha = reprDigest(headers.get("repr-digest"));
      if (received > 0) {
        if (tag !== strong) throw new NovitoraError("The file changed while it was being downloaded.");
        if (expectedSha !== null && headerSha !== null && headerSha !== expectedSha)
          throw new NovitoraError("The file changed while it was being downloaded.");
        skip = status === 206 ? 0 : received;
      } else if (headerSha !== null) {
        if (expectedSha !== null && headerSha !== expectedSha)
          throw notTheResult("the server sent a file with a different checksum");
        expectedSha = headerSha;
      }
      // Some send a part also to a request that asked for no part.
      if (status === 206) {
        const [, start, whole] = headers.get("content-range")?.match(/^bytes (\d+)-\d+\/(\d+)?/) ?? [];
        if (Number(start) !== received)
          throw new NovitoraError("The server sent another part of the file than asked for.");
        // It may send less than was asked for, and end as if that were all. Only the whole length tells.
        if (whole) size ??= Number(whole);
        if (size === null) throw new NovitoraError("The server does not say how much of the file is missing.");
      }
      // Also of a later answer: when that one breaks, nobody knows whether the bytes from it are right.
      packed = /\S/.test((headers.get("content-encoding") ?? "").replace(/identity|,/gi, ""));
      if (received > 0) return;
      const length = headers.get("content-length");
      const told = length !== null && !packed && status !== 206 ? Number(length) : null;
      size ??= told;
      if (!file && /^text\/html\b/i.test(headers.get("content-type") ?? ""))
        throw notTheResult("a web page came instead of the files");
      if (told !== null && told !== size) throw notTheResult(`${told} bytes came, and it has ${size}`);
      strong = tag && !tag.startsWith("W/") ? tag : null;
      isZip = !file && /^application\/zip\b/i.test(headers.get("content-type") ?? "");
    };
    const take = async (response: Response): Promise<void> => {
      try {
        check(response);
      } catch (error) {
        await response.body?.cancel().catch(() => {});
        throw endsAs("damaged", error);
      }
      reader = response.body?.getReader();
      since = received;
    };

    const first = await ask(0, null);
    await take(first);
    const tell = (isEnd?: boolean) => workOf(options)?.progress("download", received, size, "", isEnd);
    tell();

    // Counts the tries itself, so the request below it is sent once each time.
    const askAgain = async (cause: unknown): Promise<Response> => {
      for (let last = cause; ; ) {
        if (options.signal?.aborted) throw new AbortError();
        const answer = last instanceof APIError ? last : undefined;
        const pause = answer && !answer.retryable ? undefined : pauseBefore(tried, answer?.headers);
        // Without its mark nobody can tell whether the rest still belongs to the same file.
        const lost = packed || (received > 0 && !strong) || !client.repeats(options);
        if (lost || tried >= TRIES || pause === undefined) {
          throw last instanceof NovitoraError
            ? last
            : new APIConnectionError("The download broke off.", { cause: last });
        }
        watch.again(last, pause);
        await sleep(pause, options.signal);
        tried++;
        try {
          return await ask(received, strong, { ...options, retries: false }, tried);
        } catch (error) {
          last = error;
        }
      }
    };

    const readOn = async (): Promise<Uint8Array | undefined> => {
      for (;;) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const silence = new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error("no bytes came for a minute")), SILENCE_MS);
          });
          const part = reader
            ? await Promise.race([reader.read(), silence])
            : { done: true as const, value: undefined };
          if (part.done) {
            const missing = Math.max(skip, (size ?? 0) - received);
            if (missing > 0) throw new Error(`${missing} bytes are missing`);
            if (hasEnd() && !isWholeZip(new Uint8Array(await new Blob(last as BlobPart[]).arrayBuffer()), received)) {
              size = null; // whoever cut it named the size of what was left
              throw new Error("the end of the ZIP is missing");
            }
            if (expectedSha !== null && hexOf(hasher.digest()) !== expectedSha) {
              const error = endsAs("damaged", new NovitoraError("The downloaded file did not match its checksum."));
              restartable.add(error);
              throw error;
            }
            return undefined;
          }
          let bytes = part.value;
          if (skip > 0) {
            const cut = Math.min(skip, bytes.length);
            skip -= cut;
            bytes = bytes.subarray(cut);
          }
          if (bytes.length === 0) continue;
          received += bytes.length;
          if (size !== null && received > size)
            throw endsAs("damaged", notTheResult(`more than its ${size} bytes came`));
          hasher.update(bytes);
          if (received - since >= PROGRESS) tried = 1;
          if (hasEnd()) {
            const piece = bytes.slice(-ZIP_END);
            last.push(piece);
            kept += piece.length;
            for (let first = last[0]; first && kept - first.length >= ZIP_END; first = last[0]) {
              kept -= first.length;
              last.shift();
            }
          }
          tell();
          return bytes;
        } catch (cause) {
          await reader?.cancel().catch(() => {});
          if (cause instanceof NovitoraError) throw cause;
          await take(await askAgain(cause));
        } finally {
          clearTimeout(timer);
        }
      }
    };

    const stream = new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          const bytes = await readOn().catch((error) => {
            if (
              managed &&
              typeof error === "object" &&
              error !== null &&
              restartable.has(error) &&
              fullTries < maxFull
            ) {
              throw error;
            }
            end(error);
            throw about(origin, error);
          });
          if (bytes) return controller.enqueue(bytes);
          tell(true);
          watch.end();
          end();
          controller.close();
        },
        async cancel(reason) {
          if (!managed) {
            watch.end(new AbortError());
            end(new AbortError());
          }
          await reader?.cancel(reason);
        },
      },
      { highWaterMark: 0 },
    );
    const type = first.headers.get("content-type");
    const unnamed = isZip ? "result.zip" : "result";
    const given = file?.name ?? nameIn(first.headers.get("content-disposition")) ?? unnamed;
    const result = new Download(safeName(String(given), unnamed), size, type, stream, isZip);
    return Object.defineProperty(result, MANAGE, { value: manager });
  };

  return openAttempt();
};
