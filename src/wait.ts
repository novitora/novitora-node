// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import type { Job } from "./client.js";
import { APIConnectionError, APIError, APITimeoutError, NovitoraError, retryAfterSeconds } from "./errors.js";
import { about } from "./then-delete.js";
import {
  checkRequestOptions,
  LONGEST_PAUSE_SECONDS,
  PATIENCE_MS,
  pauseBefore,
  type RequestOptions,
  segment,
  sleep,
  type Transport,
} from "./transport.js";
import { Watch, workOf } from "./watch.js";

export interface WaitOptions<Thing = Job> extends RequestOptions {
  /**
   * Milliseconds to wait, 0 or more. Then you get the job or the batch as it is, perhaps not ended yet, and `wait()`
   * goes on. No end when left out.
   */
  maxWait?: number | undefined;
  /** Called with the job or the batch each time it was read. */
  onUpdate?: ((thing: Thing) => void) | undefined;
}

/** What `run()` and `wait()` take. */
export interface RunOptions extends WaitOptions {
  /**
   * Makes a warning an error: `true` for every one, or a list of codes, such as `["signature_broken", "font_replaced"]`.
   * You get a `JobWarningError` with the job on it. The job is done and paid, and its result can still be fetched.
   */
  failOnWarnings?: boolean | readonly string[] | undefined;
}

/** Refuses what cannot be meant, before anything is sent. */
export const checkWarnings = (chosen: RunOptions["failOnWarnings"]): void => {
  if (chosen === undefined || typeof chosen === "boolean") return;
  if (!Array.isArray(chosen) || !chosen.every((code) => typeof code === "string"))
    throw new NovitoraError('failOnWarnings is true, or a list of codes such as ["font_replaced"].');
};

/** Seconds the API holds an answer. Many proxies hang up after 30. */
export const HOLD_SECONDS = 25;
/** A waiting read may take this much longer than it was asked to wait. */
const GRACE_MS = 10_000;
const JOB_ENDS = ["succeeded", "failed", "canceled"];
const BATCH_ENDS = ["finished", "canceled"];

/** True when the job or the batch has ended. A state that you do not know means: not yet. */
export const hasEnded = ({ id, status }: { id?: unknown; status: string }): boolean => {
  const kind = String(id).split("_")[0];
  return (kind !== "batch" && JOB_ENDS.includes(status)) || (kind !== "job" && BATCH_ENDS.includes(status));
};

/** What can be waited for. */
interface Running {
  id: string;
  status: string;
}
/** Where it is read: `/v1/jobs/{id}`. */
type Kind = "jobs" | "batches";

/** Waits until it has ended, or until the caller's time is over, and gives it as it is then. */
export const waitFor = <T extends Running>(
  client: Transport,
  kind: Kind,
  first: T | undefined,
  options: WaitOptions<T>,
  until: number,
  end: number,
  id = first?.id,
): Promise<T> => {
  const work = () => askUntil(client, kind, first, options, until, end, id);
  // Nothing to ask: no call.
  return first && (hasEnded(first) || until <= now()) ? work() : client.calls.follow("wait", work, options.signal);
};

const askUntil = async <T extends Running>(
  client: Transport,
  kind: Kind,
  first: T | undefined,
  options: WaitOptions<T>,
  until: number,
  end: number,
  id: string | undefined,
): Promise<T> => {
  const { maxWait: _, onUpdate, idempotencyKey: __, ...plain } = options;
  checkRequestOptions(plain); // what has ended is not asked for
  const path = `/v1/${kind}/${segment(id as string)}`;
  let thing = first?.status ? first : undefined; // an error can name one of which only the id is known
  let heard = now();
  let failed = 0;
  let holds = true;
  let watch: Watch | undefined;
  let failure: unknown;
  try {
    while (!thing || !hasEnded(thing)) {
      const asked = now();
      const left = until - asked;
      if (thing && left < 1) return thing; // a timer can ring a bit early
      // A second less than what is left, so that the answer is here before the time is over.
      const hold = holds ? Math.max(0, Math.min(HOLD_SECONDS, secondsLeft(Math.min(until, end)) - 1)) : 0;
      const limit = Math.min(hold * 1000 + GRACE_MS, left);
      let pause = 0;
      watch ??= new Watch(plain);
      const own = watch;
      try {
        thing = await client.send(
          {
            method: "GET",
            path,
            ...(hold > 0 ? { query: { wait: hold } } : {}),
            attempt: failed + 1,
            isStep: true,
            watch,
          },
          // Sent once: the repeats are counted here. A job that nobody has read yet is read once in any case.
          { ...plain, retries: false, timeout: thing ? limit : Math.max(limit, GRACE_MS) },
          async (response) => {
            pause = Math.min(retryAfterSeconds(response.headers) ?? 0, LONGEST_PAUSE_SECONDS) * 1000;
            return (await client.readObject(response)) as T;
          },
        );
        own.end();
        watch = undefined;
        heard = now();
        failed = 0;
      } catch (error) {
        failure = error;
        // The time that ran out is the caller's, so this is no break: also not where a break is an error.
        if (thing && limit === left && error instanceof APITimeoutError) return thing;
        const answer = error instanceof APIError ? error : undefined;
        const isBreak = answer ? answer.retryable : error instanceof APIConnectionError;
        if (!isBreak || !client.repeats(plain)) throw error;
        // Something on the way does not let an answer wait. From here on the API says when to come back.
        if (!answer) holds = false;
        failed++;
        // The job goes on meanwhile, and it is paid. So here a pause of more than a minute is waited out as well.
        pause = pauseBefore(failed, answer?.headers) ?? (answer?.retryAfter as number) * 1000;
        // Whoever set a time gets the job when it is over, as it was when it was last read.
        const isOpen = until === Number.POSITIVE_INFINITY;
        if ((isOpen || !thing) && now() + pause >= (isOpen ? heard + PATIENCE_MS : until)) throw error;
        const rest = Math.max(0, until - now());
        if (thing && pause >= rest) {
          own.end(error); // there is no next try
          await sleep(rest, options.signal);
          return thing;
        }
        own.again(error, pause);
        await sleep(pause, options.signal);
        continue;
      }
      workOf(plain)?.status(thing);
      onUpdate?.(thing);
      if (hasEnded(thing)) break;
      // Also a server that answers at once and names no pause is not asked more than once a second.
      const rest = Math.max(pause, 1000 - (now() - asked));
      await sleep(Math.min(Math.max(0, rest), Math.max(0, until - now())), options.signal);
    }
  } catch (error) {
    failure = error;
    throw about(thing ?? { id: id as string }, error); // perhaps not read yet, but it is there and paid
  } finally {
    watch?.end(failure); // also when the caller's time was over
  }
  return thing;
};

/** Milliseconds on a clock that nobody can set, so a wait keeps its length when the time of the system changes. */
export const now = (): number => performance.now();
export const deadline = (maxWait: number | undefined): number => {
  if (maxWait === undefined) return Number.POSITIVE_INFINITY;
  if (typeof maxWait !== "number" || !(maxWait >= 0))
    throw new NovitoraError("maxWait is a number of milliseconds, 0 or more.");
  return now() + maxWait;
};
export const secondsLeft = (until: number): number => Math.max(0, Math.floor((until - now()) / 1000));
