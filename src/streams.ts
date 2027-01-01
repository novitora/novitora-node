// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { AbortError, NovitoraError } from "./errors.js";
import { type LazyFile, type Limiter, STREAM } from "./files.js";
import type { components } from "./generated/openapi.js";
import { checkNames } from "./options.js";
import { sendStream } from "./send-stream.js";
import { orStopped, type RequestOptions, type Transport } from "./transport.js";

type FileObject = components["schemas"]["FileObject"];

/**
 * A file that is still on its way: a stream of the web or of Node.js, the body that a store gives, a visitor's
 * `request.body`, or anything that gives bytes in a `for await`. A body that may be missing fits too, and is refused
 * when it is.
 */
export type ByteStream = ReadableStream | AsyncIterable<unknown> | Blob | null | undefined;

export interface StreamOptions {
  /** The file's name with its ending. The API reads the format from it. */
  name: string;
  /**
   * Its exact size in bytes. With it the file goes out in parts while it arrives. Without it the library has to collect
   * the whole file first, up to `maxInMemory`.
   */
  size?: number | undefined;
  /** Bytes to collect at most when nobody knows the size: 95 MB. A stream with more is refused, and nothing starts. */
  maxInMemory?: number | undefined;
}

const MB = 1024 * 1024;
const MOST_IN_MEMORY = 95 * MB;
/** What is collected without a known size is kept in pieces of so many bytes. */
const PIECE = MB;

const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

/** What gives the next bytes, and what lets go of the rest. */
interface Source {
  next: () => Promise<{ done?: boolean | undefined; value?: unknown }>;
  stop: () => void;
}

/** The parts of a Node.js stream that matter here. */
interface NodeStream {
  on?: (event: "error", heard: (error: unknown) => void) => unknown;
  destroy?: () => unknown;
  destroyed?: boolean;
  readableEnded?: boolean;
}

const sourceOf = (stream: NonNullable<ByteStream>): Source => {
  const web = stream instanceof Blob ? stream.stream() : stream;
  if ("getReader" in web) {
    const reader = web.getReader();
    return { next: () => reader.read(), stop: () => void reader.cancel().catch(() => {}) };
  }
  const steps = web[Symbol.asyncIterator]();
  const { destroy } = web as NodeStream;
  return {
    next: () => steps.next(),
    // A generator that waits for its next bytes hears `return()` only afterwards. A stream of Node.js ends at once.
    stop: () => {
      if (typeof destroy === "function") destroy.call(web);
      else void Promise.resolve(steps.return?.()).catch(() => {});
    },
  };
};

const bytesOf = (value: unknown): Uint8Array => {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  throw new NovitoraError(
    typeof value === "string"
      ? "The stream gives text, and a file is bytes: take `setEncoding()` away, or encode it."
      : "The stream gives something else than bytes.",
  );
};

/** For each call the last of its streams that is sent. */
const turns = new WeakMap<object, Promise<unknown>>();

/** A stream as a file. It can be read once only. */
export class StreamFile implements LazyFile {
  readonly name: string;
  readonly size: number | undefined;
  readonly #most: number;
  readonly #stream: NonNullable<ByteStream>;
  #source: Source | undefined;
  /** What came and was not taken yet: the end of the last piece. */
  #rest: Uint8Array = new Uint8Array(0);
  /** Its first bytes, when they were read to find out how big it is. */
  #first: Blob[] = [];
  #came = 0;
  #isOver = false;
  #isClosed = false;
  #broken: unknown;
  /** All of it, once it was collected. */
  #whole: Blob | undefined;
  /** The call that takes it. Two that read the same stream would share its bytes between them. */
  #owner: object | undefined;
  /** Where it was sent to, when it stands twice in the same call. */
  #sent: Promise<FileObject> | undefined;

  constructor(stream: ByteStream, { name, size, maxInMemory = MOST_IN_MEMORY }: StreamOptions) {
    if (typeof stream !== "object" || stream === null)
      throw new NovitoraError(
        `fromStream() got no stream${stream === undefined || stream === null ? "" : `, but a ${typeof stream}`}.`,
      );
    if (!(stream instanceof Blob) && !("getReader" in stream) && !(Symbol.asyncIterator in stream))
      throw new NovitoraError(
        "fromStream() takes a stream of the web or of Node.js, or what gives bytes in a `for await`. Of a Response take its `body`.",
      );
    if (typeof name !== "string" || !name) throw new NovitoraError('fromStream() needs a `name`, such as "film.mov".');
    if (size !== undefined && !isCount(size))
      throw new NovitoraError("`size` is the whole number of bytes in the stream.");
    if (!isCount(maxInMemory)) throw new NovitoraError("`maxInMemory` is a whole number of bytes.");
    this.name = name;
    this.size = size ?? (stream instanceof Blob ? stream.size : undefined);
    this.#most = maxInMemory;
    this.#stream = stream;
    // One that breaks while nobody reads it yet would end the whole program.
    if (!("getReader" in stream)) (stream as NodeStream).on?.("error", (error) => (this.#broken ??= error));
  }

  get [STREAM](): this {
    return this;
  }

  /** From now on it belongs to this call. */
  claim(call: object): void {
    if (this.#owner && this.#owner !== call) throw this.#used();
    this.#owner = call;
  }

  /** Fails when it cannot be read any more. */
  async check(): Promise<void> {
    if (this.#whole) return; // it stands twice in the same call
    const { locked } = this.#stream as { locked?: boolean };
    const { destroyed, readableEnded } = this.#stream as NodeStream;
    if (this.#broken !== undefined) throw this.#failed(this.#broken);
    if (this.#isClosed || (!this.#source && (locked || destroyed || readableEnded))) throw this.#used();
  }

  #used(): NovitoraError {
    return new NovitoraError(
      `The stream of ${JSON.stringify(this.name)} was read already, and it can be read only once.`,
    );
  }

  /** Fills `room` with the next bytes, and says how many there were: fewer only at the end of the stream. */
  async read(room: Uint8Array, signal?: AbortSignal): Promise<number> {
    let filled = 0;
    while (filled < room.length && (await this.#more(signal))) {
      // Copied, because some streams give the same piece of memory again and again.
      const piece = this.#rest.subarray(0, room.length - filled);
      room.set(piece, filled);
      filled += piece.length;
      this.#rest = this.#rest.subarray(piece.length);
    }
    return filled;
  }

  /** Makes sure that nothing comes after what was taken. */
  async end(signal?: AbortSignal): Promise<void> {
    while (await this.#more(signal)) this.#rest = new Uint8Array(0);
  }

  /** True when all of it has no more than so many bytes. It stops reading as soon as it knows. */
  async fits(count: number, signal?: AbortSignal): Promise<boolean> {
    if (this.#whole) return this.#whole.size <= count;
    if (this.size === 0) await this.end(signal); // nothing else would find out that it is wrong
    if (this.size !== undefined) return this.size <= count;
    const most = Math.min(count, this.#most);
    let held = this.#first.reduce((sum, { size }) => sum + size, 0);
    while (held < most && (await this.#more(signal))) {
      const room = new Uint8Array(Math.min(PIECE, most - held));
      const filled = await this.read(room, signal);
      this.#first.push(new Blob([room.subarray(0, filled)]));
      held += filled;
    }
    if (await this.#more(signal)) return false;
    this.#whole = new Blob(this.#first);
    this.#first = [];
    return this.#whole.size <= count;
  }

  /**
   * Reads one that is small, and says how many bytes it has beside its `size`, with no end when that is more than `count`.
   * One with a size is read too: the next one can stand behind it in the same form.
   */
  async more(count: number, signal?: AbortSignal): Promise<number> {
    if (this.size !== undefined) {
      await this.blob(signal);
      return 0;
    }
    return (await this.fits(count, signal)) ? (await this.blob()).size : Number.POSITIVE_INFINITY;
  }

  /** All of it, in memory. */
  async blob(signal?: AbortSignal): Promise<Blob> {
    if (this.#whole) return this.#whole;
    if (this.size !== undefined) {
      const whole = new Uint8Array(this.size);
      await this.read(whole, signal);
      await this.end(signal);
      this.#whole = new Blob([whole]);
    } else if (!(await this.fits(this.#most, signal)) || !this.#whole) {
      this.close();
      throw new NovitoraError(
        `The stream of ${JSON.stringify(this.name)} has more than ${this.#most} bytes, and without its size no more are collected. ` +
          "Give `size`, the exact number of bytes, and it goes out in parts while it arrives.",
      );
    }
    return this.#whole as Blob;
  }

  /**
   * Sends it. Stands here and not in `files.ts`, so that a web page without streams does not load the code for them.
   *
   * One stream of a call after the other and in their order: all of them together need no more memory than one, and one
   * that stands in two places always has the key of the first.
   */
  async send(
    client: Transport,
    key: string | Promise<string>,
    limit: Limiter,
    options: RequestOptions,
    patient = false,
  ): Promise<FileObject> {
    const call = this.#owner as object;
    const work = async () => {
      if (options.signal?.aborted) throw new AbortError();
      this.#sent ??= sendStream(client, this, await key, limit, options, patient);
      return this.#sent;
    };
    const sending = (turns.get(call) ?? Promise.resolve()).then(work, work);
    turns.set(call, sending);
    return orStopped(sending, options.signal);
  }

  /** Lets go of the stream and of what was collected. */
  close(): void {
    if (this.#isClosed) return;
    this.#isClosed = true;
    this.#whole = undefined;
    this.#first = [];
    this.#rest = new Uint8Array(0);
    if (this.#isOver) return;
    try {
      (this.#source ?? sourceOf(this.#stream)).stop();
    } catch {
      // Somebody else reads it.
    }
  }

  /** True when there are bytes in `#rest`, false at the end. The size is compared with each piece that comes. */
  async #more(signal: AbortSignal | undefined): Promise<boolean> {
    while (this.#rest.length === 0) {
      if (this.#isClosed) throw this.#used();
      if (this.#isOver) return false;
      let step: Awaited<ReturnType<Source["next"]>>;
      try {
        if (signal?.aborted) throw new AbortError();
        this.#source ??= sourceOf(this.#stream);
        step = await orStopped(this.#source.next(), signal);
      } catch (error) {
        this.close();
        throw error instanceof AbortError ? error : this.#failed(this.#broken ?? error);
      }
      if (step.done) {
        this.#isOver = true;
        if (this.size === undefined || this.#came === this.size) return false;
        this.close();
        throw new NovitoraError(
          `The stream of ${JSON.stringify(this.name)} ended after ${this.#came} bytes, but \`size\` says ${this.size}.`,
        );
      }
      try {
        this.#rest = bytesOf(step.value);
        this.#came += this.#rest.length;
        if (this.size !== undefined && this.#came > this.size)
          throw new NovitoraError(
            `The stream of ${JSON.stringify(this.name)} has at least ${this.#came} bytes, but \`size\` says ${this.size}.`,
          );
      } catch (error) {
        this.close();
        throw error;
      }
    }
    return true;
  }

  #failed(cause: unknown): NovitoraError {
    const why = cause instanceof Error && cause.message ? `: ${cause.message}` : "";
    return new NovitoraError(`The stream of ${JSON.stringify(this.name)} broke off after ${this.#came} bytes${why}`, {
      cause,
    });
  }
}

/**
 * A file that is still on its way, for any field that takes a file: from a store, from a visitor's upload, from another
 * program. With its `size` it goes out in parts while it arrives: of a film of many gigabytes the library holds at most
 * 64 MB at a time. A stream can be read only once, so make a new one before you make the same call again.
 *
 * ```ts
 * const film = await s3.send(new GetObjectCommand({ Bucket: "films", Key: "talk.mov" }));
 * const file = fromStream(film.Body, { name: "talk.mov", size: film.ContentLength });
 * ```
 */
export const fromStream = (stream: ByteStream, options: StreamOptions): LazyFile => {
  checkNames(options ?? {}, { name: true, size: true, maxInMemory: true });
  return new StreamFile(stream, options ?? { name: "" });
};
