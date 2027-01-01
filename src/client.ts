// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { BatchesWithRun } from "./batches.js";
import { type Download, type DownloadSource, download } from "./download.js";
import { JobFailedError, JobWarningError, NovitoraError } from "./errors.js";
import { type FileInput, type Limiter, prepareInput, type StartBody, sendAny, uploadLimiter } from "./files.js";
import type { components } from "./generated/openapi.js";
import { Account, Deliveries, Files, Fonts, Formats, Jobs, Passes, Tools, Webhooks } from "./generated/resources.js";
import type { ToolData, ToolInputs } from "./generated/tools.js";
import { canWaitForOthers, runtime } from "./runtime.js";
import {
  asPiece,
  type CallSpec,
  type ClientOptions,
  type RequestOptions,
  repeatKeyOf,
  segment,
  Transport,
  within,
} from "./transport.js";
import { checkWarnings, deadline, HOLD_SECONDS, hasEnded, now, type RunOptions, secondsLeft, waitFor } from "./wait.js";
import { asRun, workOf } from "./watch.js";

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

/** What was prepared, as the part of a call that carries it. */
const carried = (start: StartBody): Pick<CallSpec, "body" | "json" | "headers"> =>
  "body" in start ? { body: start.body, headers: { "content-type": start.body.type } } : { json: start.json };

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
    return asPiece(this.#client, options, (own) => sendAny(this.#client, file, this.#uploads, own));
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
    return asPiece(this.#client, options, async (own) => {
      const body = await prepareInput(this.#client, input, this.#uploads, own);
      const call: CallSpec = { method: "POST", path: "/v1/fonts", takesKey: true, ...carried(body) };
      return this.#client.json<Schemas["Font"]>(call, own);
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
  readonly batches: BatchesWithRun;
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
    this.batches = new BatchesWithRun(client, this.#uploads);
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
   * unfinished job when that time is over, so look at its `status`. `maxTotal` limits all of the call, and throws.
   */
  run<Name extends ToolName>(tool: Name, input: ToolInput<Name>, options?: RunOptions): Promise<Job<Name>>;
  /** A tool that is newer than this version of the library. */
  run<Name extends string>(
    tool: Name extends ToolName ? never : Name,
    input: Record<string, unknown>,
    options?: RunOptions,
  ): Promise<Job>;
  async run(tool: string, input: Record<string, unknown>, options: RunOptions = {}): Promise<Job> {
    checkWarnings(options.failOnWarnings);
    const until = deadline(options.maxWait);
    const all = this.#client.asOne({ ...options, idempotencyKey: repeatKeyOf(options) });
    return asRun(tool, all, () =>
      asPiece(this.#client, all, async (own, end) => {
        const { maxWait: _, onUpdate, failOnWarnings: __, ...plain } = own;
        const job = await this.#start(tool, input, plain, until, end);
        onUpdate?.(job);
        return this.#wait(job, own, until, end);
      }),
    );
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
  async wait<Name extends string = string>(job: Job<Name> | string, options: RunOptions = {}): Promise<Job<Name>> {
    checkWarnings(options.failOnWarnings);
    const until = deadline(options.maxWait);
    const known = typeof job === "string" ? undefined : job;
    const id = typeof job === "string" ? job : job?.id;
    if (typeof id !== "string") throw new NovitoraError("wait() takes a job, or its id.");
    const all = this.#client.asOne(options);
    return (await within(all, (own, end) => this.#wait(known, own, until, end, id))) as Job<Name>;
  }

  /**
   * Fetches a result: of a job (a ZIP when it made several files), of a batch (a ZIP) or one file. It uses the link, or the API itself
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
    if (typeof method !== "string" || !/^[\w-]+$/.test(method))
      throw new NovitoraError("The method is a text, such as GET.");
    if (typeof path !== "string" || !path.startsWith("/") || path.startsWith("//"))
      throw new NovitoraError("The path has to begin with /, such as /v1/jobs.");
    const safe = ["GET", "PUT", "DELETE"].includes(method.toUpperCase());
    return this.#client.json<T>(
      {
        ...call,
        method: method.toUpperCase(),
        path,
        repeat: safe ? "always" : "refused",
        mayBeEmpty: true,
        ...(options.idempotencyKey === undefined ? {} : { takesKey: true }),
      },
      options,
    );
  }

  /** With `until`, the answer may wait for the end of the job, as long as there is time until then and until `end`. */
  async #start(
    tool: string,
    input: Record<string, unknown>,
    options: RequestOptions,
    until = now(),
    end = Number.POSITIVE_INFINITY,
  ): Promise<Job> {
    if (typeof input !== "object" || input === null)
      throw new NovitoraError("The second value is an object with the tool's fields.");
    const path = `/v1/tools/${segment(tool)}`;
    return asPiece(this.#client, options, async (own) => {
      const body = await prepareInput(this.#client, input, this.#uploads, own);
      // Of what the uploads have left over. A second less than all of it, so that the job is known before the end.
      const hold = Math.max(0, Math.min(HOLD_SECONDS, secondsLeft(until), secondsLeft(end) - 1));
      const call: CallSpec = {
        method: "POST",
        path,
        takesKey: true,
        ...carried(body),
        ...(hold > 0 ? { query: { wait: hold }, hold } : {}),
      };
      const job = await this.#client.json<Job>(call, own);
      runtime.remember?.(job.id, body.sent);
      workOf(own)?.status(job);
      return job;
    });
  }

  async #wait(first: Job | undefined, options: RunOptions, until: number, end: number, id?: string): Promise<Job> {
    const { failOnWarnings = false, ...waiting } = options;
    const job = await waitFor(this.#client, "jobs", first, waiting, until, end, id);
    if (hasEnded(job) && job.status !== "succeeded") throw new JobFailedError(job as Schemas["Job"]);
    const warnings = failOnWarnings === false || !hasEnded(job) ? [] : (job.warnings ?? []);
    const chosen = Array.isArray(failOnWarnings)
      ? warnings.filter(({ code }) => failOnWarnings.includes(code))
      : warnings;
    if (chosen.length > 0) throw new JobWarningError(job as Schemas["Job"], chosen);
    return job;
  }
}
