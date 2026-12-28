// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { type Download, type DownloadSource, download } from "./download.js";
import {
  APIConnectionError,
  APIError,
  APITimeoutError,
  JobFailedError,
  NovitoraError,
  retryAfterSeconds,
} from "./errors.js";
import {
  type FileInput,
  type Limiter,
  openFile,
  prepareInput,
  type StartBody,
  sendFile,
  uploadLimiter,
} from "./files.js";
import type { components } from "./generated/openapi.js";
import { Account, Deliveries, Files, Fonts, Formats, Jobs, Passes, Tools, Webhooks } from "./generated/resources.js";
import type { ToolData, ToolInputs } from "./generated/tools.js";
import { canWaitForOthers } from "./runtime.js";
import {
  type CallSpec,
  type ClientOptions,
  checkRequestOptions,
  keyed,
  pauseBefore,
  type RequestOptions,
  readObject,
  repeatKeyOf,
  segment,
  sleep,
  Transport,
} from "./transport.js";

type Schemas = components["schemas"];

/** The tools this version knows. `run()` takes newer ones too, by their name. */
export type ToolName = keyof ToolInputs;
/** What a tool takes. */
export type ToolInput<Name extends ToolName = ToolName> = ToolInputs[Name];
/** One run of a tool. `data` has the facts it found. */
export type Job<Name extends string = string> = Schemas["Job"] & {
  data: (Name extends keyof ToolData ? ToolData[Name] : Record<string, unknown>) | null;
};
export type FileObject = Schemas["FileObject"];

export interface WaitOptions extends RequestOptions {
  /**
   * Milliseconds to wait, 0 or more. Then you get the job as it is, perhaps not ended yet, and `wait(job)` goes on. No
   * end when left out.
   */
  maxWait?: number;
  /** Called with the job each time it was read. */
  onUpdate?: (job: Job) => void;
}

/** Seconds the API holds an answer. Many proxies hang up after 30. */
const HOLD_SECONDS = 25;
/** A waiting read may take this much longer than it was asked to wait. */
const GRACE_MS = 10_000;
/** The job goes on while the connection is gone, so waiting does too: this long, or as long as `maxWait` says. */
const PATIENCE_MS = 5 * 60_000;
const ENDED = new Set(["succeeded", "failed", "canceled"]);

/** True when the job has ended. A state that you do not know means: not yet. */
export const hasEnded = (job: { status: string }): boolean => ENDED.has(job.status);

/** What was prepared, as the part of a call that carries it. */
const carried = (body: StartBody): Pick<CallSpec, "body" | "json" | "headers"> =>
  "body" in body ? { ...body, headers: { "content-type": body.body.type } } : body;

/** The calls for files, and `upload`, which makes several of them. */
class FilesWithUpload extends Files {
  readonly #client: Transport;
  readonly #uploads: Limiter | undefined;

  constructor(client: Transport, uploads: Limiter | undefined) {
    super(client);
    this.#client = client;
    this.#uploads = uploads;
  }

  /** Sends a file once, to use it in several tools. For one tool you do not need this: `run()` sends files itself. */
  async upload(
    file: Exclude<FileInput, string | { readonly id: string }>,
    options: RequestOptions = {},
  ): Promise<FileObject> {
    const key = repeatKeyOf(options);
    const opened = await openFile(file, "file");
    return keyed(key, () => sendFile(this.#client, opened, key, uploadLimiter(this.#uploads), options));
  }
}

/** The calls for the fonts of your team, and `add`, which takes the font itself too. */
class FontsWithAdd extends Fonts {
  readonly #client: Transport;
  readonly #uploads: Limiter | undefined;

  constructor(client: Transport, uploads: Limiter | undefined) {
    super(client);
    this.#client = client;
    this.#uploads = uploads;
  }

  /**
   * Adds a font to those of your team, so that its files are drawn in it. `licensed: true` is your word that the
   * font's licence allows that. It takes some seconds until the font is `ready`: read it again with `get()`.
   */
  async add(input: Schemas["FontInput"], options: RequestOptions = {}): Promise<Schemas["Font"]> {
    const key = repeatKeyOf(options);
    return keyed(key, async () => {
      const body = await prepareInput(this.#client, input, key, uploadLimiter(this.#uploads), options);
      const call: CallSpec = { method: "POST", path: "/v1/fonts", takesKey: true, ...carried(body) };
      return this.#client.json<Schemas["Font"]>(call, { ...options, idempotencyKey: key });
    });
  }
}

/**
 * The Novitora API.
 *
 * ```ts
 * import { fromPath, Novitora, save } from "@novitora/sdk/node";
 *
 * const novitora = new Novitora(); // reads NOVITORA_API_KEY
 * const job = await novitora.run("convert", { file: fromPath("invoice.docx"), to: "pdf" });
 * await save(novitora.download(job), "invoice.pdf");
 * ```
 */
export class Novitora {
  readonly account: Account;
  readonly deliveries: Deliveries;
  readonly files: FilesWithUpload;
  readonly fonts: FontsWithAdd;
  readonly formats: Formats;
  readonly jobs: Jobs;
  readonly passes: Passes;
  readonly tools: Tools;
  readonly webhooks: Webhooks;
  readonly #client: Transport;
  readonly #uploads = canWaitForOthers() ? uploadLimiter() : undefined;

  constructor(options: ClientOptions = {}) {
    const client = new Transport(options);
    this.#client = client;
    this.account = new Account(client);
    this.deliveries = new Deliveries(client);
    this.files = new FilesWithUpload(client, this.#uploads);
    this.fonts = new FontsWithAdd(client, this.#uploads);
    this.formats = new Formats(client);
    this.jobs = new Jobs(client);
    this.passes = new Passes(client);
    this.tools = new Tools(client);
    this.webhooks = new Webhooks(client);
  }

  /** The API's address. */
  get baseURL(): string {
    return this.#client.baseURL;
  }

  /**
   * Runs a tool and waits for its result, however long that takes. Files are sent for you, and a repeat after a lost
   * connection never makes a second job.
   *
   * Throws `JobFailedError` when the job failed or was canceled, with the job on the error. With `maxWait` you get the
   * unfinished job when that time is over, so look at its `status`.
   */
  run<Name extends ToolName>(tool: Name, input: ToolInput<Name>, options?: WaitOptions): Promise<Job<Name>>;
  /** A tool that is newer than this version of the library. */
  run<Name extends string>(
    tool: Name extends ToolName ? never : Name,
    input: Record<string, unknown>,
    options?: WaitOptions,
  ): Promise<Job>;
  async run(tool: string, input: Record<string, unknown>, options: WaitOptions = {}): Promise<Job> {
    const { maxWait, onUpdate, ...plain } = options;
    const until = deadline(maxWait);
    const job = await this.#start(tool, input, plain, until);
    onUpdate?.(job);
    return this.#wait(job, options, until);
  }

  /** Starts a tool and gives the job at once, usually `queued`. `wait(job)` waits for it later, also from another program. */
  start<Name extends ToolName>(tool: Name, input: ToolInput<Name>, options?: RequestOptions): Promise<Job<Name>>;
  start<Name extends string>(
    tool: Name extends ToolName ? never : Name,
    input: Record<string, unknown>,
    options?: RequestOptions,
  ): Promise<Job>;
  start(tool: string, input: Record<string, unknown>, options: RequestOptions = {}): Promise<Job> {
    return this.#start(tool, input, options);
  }

  /** Waits for a job, given as it is or by its id. The same rules as `run()`. */
  async wait<Name extends string = string>(job: Job<Name> | string, options: WaitOptions = {}): Promise<Job<Name>> {
    const until = deadline(options.maxWait);
    const known = typeof job === "string" ? undefined : job;
    const id = typeof job === "string" ? job : job.id;
    return (await this.#wait(known, options, until, id)) as Job<Name>;
  }

  /**
   * Fetches a result: of a job (a ZIP when it made several files) or one file of it. It uses the link, or the API itself
   * when there is none, and goes on where it stopped when the connection breaks.
   */
  download(source: DownloadSource, options: RequestOptions = {}): Promise<Download> {
    return download(this.#client, source, options);
  }

  /** Any call of the API, also one that is newer than this library. */
  request<T = unknown>(
    method: string,
    path: string,
    call: Pick<CallSpec, "query" | "json"> = {},
    options: RequestOptions = {},
  ): Promise<T> {
    if (!path.startsWith("/") || path.startsWith("//"))
      throw new NovitoraError("The path has to begin with /, such as /v1/jobs.");
    const safe = ["GET", "PUT", "DELETE"].includes(method.toUpperCase());
    return this.#client.json<T>(
      {
        ...call,
        method: method.toUpperCase(),
        path,
        repeat: safe ? "always" : "refused",
        ...(options.idempotencyKey === undefined ? {} : { takesKey: true }),
      },
      options,
    );
  }

  /** With `until`, the answer may wait for the end of the job, as long as there is time. */
  async #start(tool: string, input: Record<string, unknown>, options: RequestOptions, until = now()): Promise<Job> {
    if (typeof input !== "object" || input === null)
      throw new NovitoraError("The second value is an object with the tool's fields.");
    const path = `/v1/tools/${segment(tool)}`;
    const key = repeatKeyOf(options);
    return keyed(key, async () => {
      const body = await prepareInput(this.#client, input, key, uploadLimiter(this.#uploads), options);
      const hold = Math.min(HOLD_SECONDS, secondsLeft(until)); // of what the uploads have left over
      const call: CallSpec = {
        method: "POST",
        path,
        takesKey: true,
        ...carried(body),
        ...(hold > 0 ? { query: { wait: hold }, hold } : {}),
      };
      return this.#client.json<Job>(call, { ...options, idempotencyKey: key });
    });
  }

  async #wait(first: Job | undefined, options: WaitOptions, until: number, id = first?.id): Promise<Job> {
    const { maxWait: _, onUpdate, idempotencyKey: __, ...plain } = options;
    checkRequestOptions(plain); // a job that has ended is not asked for
    const path = `/v1/jobs/${segment(id as string)}`;
    let job = first;
    let heard = now();
    let failed = 0;
    let holds = true;
    try {
      while (!job || !hasEnded(job)) {
        const asked = now();
        const left = until - asked;
        if (job && left <= 0) return job;
        // A second less than what is left, so that the answer is here before the time is over.
        const hold = holds ? Math.max(0, Math.min(HOLD_SECONDS, Math.floor(left / 1000) - 1)) : 0;
        const limit = Math.min(hold * 1000 + GRACE_MS, left);
        let pause = 0;
        try {
          job = await this.#client.send(
            { method: "GET", path, ...(hold > 0 ? { query: { wait: hold } } : {}) },
            // Sent once: the repeats are counted here. A job that nobody has read yet is read once in any case.
            { ...plain, retries: false, timeout: job ? limit : Math.max(limit, GRACE_MS) },
            async (response) => {
              pause = (retryAfterSeconds(response.headers) ?? 0) * 1000;
              return (await readObject(response)) as Job;
            },
          );
          heard = now();
          failed = 0;
        } catch (error) {
          // The time that ran out is the caller's, so this is no break: also not where a break is an error.
          if (job && limit === left && error instanceof APITimeoutError) return job;
          const answer = error instanceof APIError ? error : undefined;
          const isBreak = answer ? answer.retryable : error instanceof APIConnectionError;
          if (!isBreak || !this.#client.repeats(plain)) throw error;
          // Something on the way does not let an answer wait. From here on the API says when to come back.
          if (!answer) holds = false;
          failed++;
          // The job goes on meanwhile, and it is paid. So here a pause of more than a minute is waited out as well.
          pause = pauseBefore(failed, answer?.headers) ?? (answer?.retryAfter as number) * 1000;
          // Whoever set a time gets the job when it is over, as it was when it was last read.
          const isOpen = until === Number.POSITIVE_INFINITY;
          if ((isOpen || !job) && now() + pause >= (isOpen ? heard + PATIENCE_MS : until)) throw error;
          await sleep(Math.min(pause, Math.max(0, until - now())), options.signal);
          continue;
        }
        onUpdate?.(job);
        if (hasEnded(job)) break;
        // Also a server that answers at once and names no pause is not asked more than once a second.
        const rest = Math.max(pause, 1000 - (now() - asked));
        await sleep(Math.min(Math.max(0, rest), Math.max(0, until - now())), options.signal);
      }
    } catch (error) {
      if (error instanceof NovitoraError && job) error.job ??= job as Schemas["Job"];
      throw error;
    }
    if (job.status !== "succeeded") throw new JobFailedError(job as Schemas["Job"]);
    return job;
  }
}

/** Milliseconds on a clock that nobody can set, so a wait keeps its length when the time of the system changes. */
const now = (): number => performance.now();
const deadline = (maxWait: number | undefined): number => {
  if (maxWait === undefined) return Number.POSITIVE_INFINITY;
  if (typeof maxWait !== "number" || !(maxWait >= 0))
    throw new NovitoraError("maxWait is a number of milliseconds, 0 or more.");
  return now() + maxWait;
};
const secondsLeft = (until: number): number => Math.max(0, Math.floor((until - now()) / 1000));
