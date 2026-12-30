// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import type { ToolName } from "./client.js";
import { NovitoraError } from "./errors.js";
import { type Limiter, prepareBatch, uploadLimiter } from "./files.js";
import type { components } from "./generated/openapi.js";
import { Batches } from "./generated/resources.js";
import type { BatchInputs } from "./generated/tools.js";
import { type CallSpec, keyed, type RequestOptions, repeatKeyOf, segment, type Transport } from "./transport.js";
import { BATCH, deadline, type WaitOptions, waitFor } from "./wait.js";
import { asRun, workOf } from "./watch.js";

/** Many jobs of one tool, started with one call. `counts` says how many of them succeeded, `failures` why others did not. */
export type Batch = components["schemas"]["Batch"];
/** What a batch of a tool takes: `files` with the options for all of them, or `jobs`, each with options of its own. */
export type BatchInput<Name extends ToolName = ToolName> = BatchInputs[Name];

/** The calls for batches, and those that start one and wait for it. */
export class BatchesWithRun extends Batches {
  readonly #client: Transport;
  readonly #uploads: Limiter | undefined;

  constructor(client: Transport, uploads: Limiter | undefined) {
    super(client);
    this.#client = client;
    this.#uploads = uploads;
  }

  /**
   * Runs a tool on up to 1,000 files and waits until all of them are done, however long that takes. `files` takes what
   * `file` takes in `run()`; those on this machine are sent first, a few at a time.
   *
   * A file that fails is no error: `counts` and `failures` of the batch say how it went, also when it was canceled. An
   * exception means that the batch could not start, or that nobody can tell. With `maxWait` you get the unfinished batch
   * when that time is over, so look at its `status`.
   */
  run<Name extends ToolName>(tool: Name, input: BatchInput<Name>, options?: WaitOptions<Batch>): Promise<Batch>;
  /** A tool that is newer than this version of the library. */
  run<Name extends string>(
    tool: Name extends ToolName ? never : Name,
    input: Record<string, unknown>,
    options?: WaitOptions<Batch>,
  ): Promise<Batch>;
  async run(tool: string, input: Record<string, unknown>, options: WaitOptions<Batch> = {}): Promise<Batch> {
    const until = deadline(options.maxWait);
    const own = this.#client.asOne(options);
    return asRun(tool, own, async () => {
      const { maxWait: _, onUpdate, ...plain } = own;
      const batch = await this.#start(tool, input, plain);
      onUpdate?.(batch);
      return waitFor(this.#client, BATCH, batch, own, until);
    });
  }

  /** Starts a batch and gives it at once, when its files are sent. `wait(batch)` waits for it later. */
  start<Name extends ToolName>(tool: Name, input: BatchInput<Name>, options?: RequestOptions): Promise<Batch>;
  start<Name extends string>(
    tool: Name extends ToolName ? never : Name,
    input: Record<string, unknown>,
    options?: RequestOptions,
  ): Promise<Batch>;
  start(tool: string, input: Record<string, unknown>, options: RequestOptions = {}): Promise<Batch> {
    return this.#start(tool, input, options);
  }

  /** Waits for a batch, given as it is or by its id, also from another program. The same rules as `run()`. */
  async wait(batch: Batch | string, options: WaitOptions<Batch> = {}): Promise<Batch> {
    const until = deadline(options.maxWait);
    const own = this.#client.asOne(options);
    return typeof batch === "string"
      ? waitFor(this.#client, BATCH, undefined, own, until, batch)
      : waitFor(this.#client, BATCH, batch, own, until);
  }

  async #start(tool: string, input: Record<string, unknown>, options: RequestOptions): Promise<Batch> {
    if (typeof input !== "object" || input === null || Array.isArray(input))
      throw new NovitoraError("The second value is an object with `files` and the tool's options, or with `jobs`.");
    const path = `/v1/batches/${segment(tool)}`;
    const key = repeatKeyOf(options);
    const own = this.#client.asOne(options);
    return keyed(key, async () => {
      const json = await prepareBatch(this.#client, input, key, uploadLimiter(this.#uploads), own);
      const call: CallSpec = { method: "POST", path, takesKey: true, json, patient: true };
      const batch = await this.#client.json<Batch>(call, { ...own, idempotencyKey: key });
      workOf(own)?.status(batch);
      return batch;
    });
  }
}
