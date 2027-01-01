// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import {
  AbortError,
  APIError,
  APITimeoutError,
  didNothing,
  JobFailedError,
  JobWarningError,
  requestIdOf,
} from "./errors.js";
import { endOf, isOver } from "./last-calls.js";
import { classOf, nameOf, onlyKnown } from "./report.js";
import { hasEnded } from "./wait.js";
import type { Watch } from "./watch.js";

interface EventOf<Type extends string> {
  readonly type: Type;
  /** Everything that one call of a method did has the same number, such as all of one `run()`. */
  readonly run: number;
}

/** `run()` or `batches.run()` has begun or ended. */
export interface RunEvent extends EventOf<"run"> {
  readonly tool: string;
  /**
   * `started`, then how it ended: `succeeded`, `failed` or `canceled` for a job, `finished` or `canceled` for a batch,
   * `unfinished` when `maxWait` was over, `stopped` when you stopped it.
   */
  readonly state: string;
  readonly job_id?: string;
  readonly batch_id?: string;
  /** The class of the error, such as `ServerError`. */
  readonly error?: string;
  readonly code?: string;
  /** From its start to its end. */
  readonly ms?: number;
}

/** A request has ended, with all its tries. A download has ended when its last byte is here. */
export interface CallEvent extends EventOf<"call"> {
  /** Without ids: `GET /v1/jobs/{id}`. `PUT {upload}` sends a part of a file, `GET {result}` follows a result link. */
  readonly call: string;
  /** Its `retry` events have the same number. */
  readonly call_id: number;
  /** Whom it went to, such as `api.novitora.com`. */
  readonly host: string;
  /** Of the last answer, when there was one. */
  readonly status?: number;
  readonly attempts: number;
  /** All tries and the pauses between them. */
  readonly ms: number;
  readonly request_id?: string;
  readonly error?: string;
  readonly code?: string;
}

/** A try went wrong, and another one follows. */
export interface RetryEvent extends EventOf<"retry"> {
  readonly call: string;
  readonly call_id: number;
  readonly host: string;
  /** The number of the try that follows: 2 for the first repeat. */
  readonly attempt: number;
  /** `connection_lost`, `timeout`, `rate_limited` (429), `unavailable` (425, 503), `damaged` or `server_error`. */
  readonly reason: string;
  /** The pause before it. */
  readonly wait_ms: number;
  readonly status?: number;
  readonly request_id?: string;
  /** How long the try took that went wrong. */
  readonly ms: number;
}

/** A file of more than 20 MB on its way to us, after each of its parts, or a result on its way to you. */
export interface ProgressEvent extends EventOf<"progress"> {
  readonly what: "upload" | "download";
  readonly bytes: number;
  /** Bytes in all, when they are known. */
  readonly of?: number;
  readonly file_id?: string;
}

/** A job or a batch has another status than before. */
export interface JobEvent extends EventOf<"job"> {
  readonly job_id?: string;
  readonly batch_id?: string;
  readonly status: string;
}

/**
 * What the library is doing. None of them ever has a key, a link, a file name, the value of an option or your
 * `reference`. New types and new fields can come, so let through what you do not know.
 */
export type NovitoraEvent = RunEvent | CallEvent | RetryEvent | ProgressEvent | JobEvent;

/**
 * Every field that an event can have, in its order. What is not on this list does not go out. The library for Python has
 * the same list.
 */
const FIELDS: Record<NovitoraEvent["type"], string> = {
  run: "tool state job_id batch_id error code ms",
  call: "call call_id host status attempts ms request_id error code",
  retry: "call call_id host attempt reason wait_ms status request_id ms",
  progress: "what bytes of file_id",
  job: "job_id batch_id status",
};

/** An event for each twentieth of a download, but not for less than this. */
const LEAST_STEP = 1024 * 1024;

const now = (): number => performance.now();

let runs = 0;
let calls = 0;

type Listener = (event: NovitoraEvent) => void;
type Fields = Record<string, unknown>;
interface Running {
  id: string;
  status: string;
}

const idOf = (thing: { id?: unknown } | undefined): Fields =>
  thing ? { [`${thing.id}`.startsWith("batch_") ? "batch_id" : "job_id"]: thing.id } : {};

const reasonOf = (error: unknown): string => {
  if (error instanceof APITimeoutError) return "timeout";
  if (error instanceof APIError) {
    if (error.status === 429) return "rate_limited";
    if (error.status === 409 && error.retryable) return "damaged";
    return didNothing(error.status) ? "unavailable" : "server_error";
  }
  return endOf(error) === "damaged" ? "damaged" : "connection_lost";
};

/** Without a port it is 443, the usual one of https. */
const hostOf = (url: string | undefined): string => {
  if (!url) return "";
  const { host, port, protocol } = new URL(url);
  return protocol === "http:" && !port ? `${host}:80` : host;
};

/** What one call of a method does, from its start to its end. */
export class Work {
  readonly #tell: (type: NovitoraEvent["type"], fields: Fields) => void;
  readonly #ids = new WeakMap<Watch, number>();
  readonly #bytes = new Map<string, number>();
  #status = "";

  constructor(tell: (type: NovitoraEvent["type"], run: number, fields: Fields) => void) {
    const run = ++runs;
    let isOver = false;
    this.#tell = (type, fields) => {
      // When a run was stopped, a part of a file can still be on its way. The end of a run is the last that is told.
      if (isOver) return;
      isOver = type === "run" && fields.state !== "started";
      tell(type, run, fields);
    };
  }

  async run<Thing extends Running>(name: string, work: () => Promise<Thing>): Promise<Thing> {
    const began = now();
    const tool = /^[a-z0-9-]+$/.test(name) ? name : "{id}"; // anything else is none, but it may be something secret
    this.#tell("run", { tool, state: "started" });
    try {
      const thing = await work();
      const state = hasEnded(thing) ? thing.status : "unfinished";
      this.#tell("run", { tool, state, ...idOf(thing), ms: now() - began });
      return thing;
    } catch (error) {
      const { code, job, batch } = (error ?? {}) as { code?: unknown; job?: Running; batch?: Running };
      const hasJob = error instanceof JobFailedError || error instanceof JobWarningError;
      const state = hasJob ? error.job.status : error instanceof AbortError ? "stopped" : "failed";
      const fields = { tool, state, ...idOf(job ?? batch), error: classOf(error), code, ms: now() - began };
      this.#tell("run", fields);
      throw error;
    }
  }

  /** Told only when it is another status than before: a job is read every few seconds. */
  status(thing: Running): void {
    const status = `${thing.id} ${thing.status}`;
    if (status === this.#status) return;
    this.#status = status;
    this.#tell("job", { ...idOf(thing), status: thing.status });
  }

  #about(watch: Watch): Fields {
    const id = this.#ids.get(watch) ?? ++calls;
    this.#ids.set(watch, id);
    return { call: nameOf(watch.to), call_id: id, host: hostOf(watch.to[2]) };
  }

  retry(watch: Watch, error: unknown, pause: number, ms: number): void {
    const { status, requestId } = (error ?? {}) as Partial<APIError>; // a stream can fail without one
    const known = {
      attempt: watch.attempts + 1,
      reason: reasonOf(error),
      wait_ms: pause,
      status,
      request_id: requestId,
      ms,
    };
    this.#tell("retry", { ...this.#about(watch), ...known });
  }

  call(watch: Watch, error: unknown): void {
    const answer = error ? undefined : watch.answer;
    const { status, code, requestId } = (error ?? {}) as Partial<APIError>;
    // The clock of `maxTotal` stops a request as the caller does, but it is a time that ran out.
    const isLate = error instanceof AbortError && isOver(watch.signal?.reason);
    this.#tell("call", {
      ...this.#about(watch),
      attempts: watch.attempts,
      ms: watch.ms,
      status: answer?.status ?? status,
      request_id: answer ? requestIdOf(answer.headers) : requestId,
      error: isLate ? "APITimeoutError" : error ? classOf(error) : undefined,
      code,
    });
  }

  /** Not told when that is hardly more than the last time. The end is told in any case. */
  progress(what: "upload" | "download", bytes: number, of: number | null, fileId = "", isEnd = bytes === of): void {
    const last = this.#bytes.get(fileId);
    const step = what === "upload" ? 1 : Math.max(LEAST_STEP, (of ?? 0) / 20);
    if (last !== undefined && (bytes <= last || (bytes < last + step && !isEnd))) return;
    this.#bytes.set(fileId, bytes);
    this.#tell("progress", { what, bytes, of, file_id: fileId });
  }
}

/**
 * Hands the events of a client on, to the caller's function and to the log. Gives what begins a piece of work, or
 * undefined when nobody wants to know: then nothing here does any work.
 */
export const openEvents = (...wanted: (Listener | undefined)[]): (() => Work) | undefined => {
  const listeners = wanted.filter((one) => one !== undefined);
  if (listeners.length === 0) return undefined;
  let hasThrown = false;
  /** Without the error's message: nobody knows what stands in that. */
  const warn = (error: unknown): void => {
    if (hasThrown) return;
    hasThrown = true;
    console.warn(`Novitora: your onEvent function threw (${classOf(error)}). The work goes on. This is said once.`);
  };
  return () =>
    new Work((type, run, fields) => {
      for (const listener of listeners) {
        // One of its own for each, because the caller can change it.
        const event = { type, run, ...onlyKnown(FIELDS[type], fields) } as unknown as NovitoraEvent;
        // An `async` function that fails would otherwise end the whole program.
        new Promise((resolve) => resolve(listener(event))).catch(warn);
      }
    });
};
