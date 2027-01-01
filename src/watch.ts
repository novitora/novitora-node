// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { FACTS, NovitoraError } from "./errors.js";
import type { Work } from "./events.js";

// The places where the library says what it does. What becomes of that stands in `events.ts`, which a web page loads only
// when it wants to know. So everything here is small, and nothing of `events.ts` is imported but its types.

/** In the options of a call: the piece of work it belongs to. A symbol, so that no caller can meet it. */
export const WORK: unique symbol = Symbol("novitora.work");
/** Undefined when nobody wants to know. */
export const workOf = (options: object): Work | undefined => (options as { [WORK]?: Work })[WORK];

const now = (): number => performance.now();

/** What an error knows of its request: how it was called, how often it was sent and how long it took. */
export type Facts = () => Pick<Watch, "to" | "attempts" | "ms">;

/**
 * One request with all its tries. Whoever repeats says so here, and whoever makes it ends it. It counts in any case,
 * because an error says how many tries there were.
 */
export class Watch {
  readonly #work: Work | undefined;
  readonly #began = now();
  #tryBegan = this.#began;
  #ended = false;
  #failed = false;
  /** How many were sent. */
  attempts = 0;
  /** From its start to its end. */
  ms = 0;
  /** The method, the path when it went to the API, and the whole address. Empty until it is sent. */
  to: readonly string[] = [];
  /** Of the last try, if one came. */
  answer: Response | undefined;
  /** What can stop it: the caller, or the clock of `maxTotal`. */
  readonly signal: AbortSignal | undefined;

  constructor(options: { signal?: AbortSignal | undefined }) {
    this.#work = workOf(options);
    this.signal = options.signal;
  }

  /** A try begins. */
  sent(...to: readonly string[]): void {
    this.attempts++;
    this.#tryBegan = now();
    this.to = to;
    this.answer = undefined;
  }

  /** This went wrong, and after `pause` milliseconds comes another try. */
  again(error: unknown, pause: number): void {
    this.#work?.retry(this, error, pause, now() - this.#tryBegan);
  }

  /**
   * It is over, well or with an error. Only the first end counts, and what was never sent has none. One that failed is
   * named on every error that comes of it.
   */
  end(error?: unknown): void {
    if (!this.to[0]) return;
    if (!this.#ended) {
      this.#ended = true;
      this.#failed = error !== undefined;
      this.ms = now() - this.#began;
      this.#work?.call(this, error);
    }
    if (!this.#failed || !(error instanceof NovitoraError)) return;
    const { to, attempts, ms } = this;
    // A function, so that nothing which prints an error shows an address: whoever knows a link has the file.
    const facts: Facts = () => ({ to: to.slice(0, 2), attempts, ms });
    Object.defineProperty(error, FACTS, { value: facts, configurable: true });
  }
}

/** Does a whole `run()`, and tells its beginning and its end when somebody wants to know. */
export const asRun = <Thing extends { id: string; status: string }>(
  tool: string,
  options: object,
  work: () => Promise<Thing>,
): Promise<Thing> => workOf(options)?.run(tool, work) ?? work();
