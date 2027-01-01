// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { AbortError, APIConnectionError, APIError, APITimeoutError } from "./errors.js";

/**
 * How the calls before this one ended, for the header `Novitora-Last-Call`. The API sees only what reaches it: a request
 * that ran out of time or a download that broke off is known here alone, and so is a version of this library in which
 * that happens more often.
 *
 * It holds words from the two lists below, milliseconds, and the API's own request id. Never a file's name, an address,
 * a text or a key: whatever is added here has to stay like that, because people were told so.
 */
export type Kind = "start" | "upload" | "wait" | "download" | "other";
/** Of a call that is a single request. */
const kindOf = ({ method, path }: { method: string; path: string }): Kind =>
  method === "POST" && /^\/v1\/(tools|batches)\/[^/]+$/.test(path) ? "start" : "other";

/** `refused`: the API said no. `late`: no answer in time. `broken`: the connection. `stopped`: by the caller. */
type End = "ok" | "refused" | "late" | "broken" | "damaged" | "stopped";

const REQUEST_ID = /^req_[A-Za-z0-9]{1,60}$/;
/** So many are kept while no request goes out. The oldest go first. */
const KEPT = 20;
/** So many go with one request. */
const TOLD = 5;
const LONGEST_MS = 999_999_999;

const ends = new WeakMap<object, End>();
/** Says of an error what its class does not tell. `damaged`: what came was not the result, or not all of it. */
export const endsAs = <Problem>(end: End, error: Problem): Problem => {
  if (typeof error === "object" && error !== null) ends.set(error, end);
  return error;
};

/** Why a signal stopped a call whose `maxTotal` was over. Inside the call that looks like a stop by the caller. */
export const OVER = new Error("The time of `maxTotal` is over.");
/** Node.js puts the reason of a signal inside an error of its own. */
export const isOver = (reason: unknown): boolean =>
  reason === OVER || (reason instanceof Error && reason.cause === OVER);

/** Undefined for a slip in the caller's own code, which was no call at all. */
export const endOf = (error: unknown, reason?: unknown): End | undefined => {
  if (error instanceof AbortError) return isOver(reason) ? "late" : "stopped";
  if (error instanceof APITimeoutError) return "late";
  if (error instanceof APIConnectionError) return "broken";
  if (error instanceof APIError) return "refused";
  return typeof error === "object" && error !== null ? ends.get(error) : undefined;
};

/**
 * Hears how a call ended: without an error when it went well. Only the first word counts. `reason` is why it was stopped,
 * where the signal of the call does not say it.
 */
export type Ending = (error?: unknown, answer?: Response, reason?: unknown) => void;

/** What a client has that tells nothing: in a web page, and where `telemetry` is off. */
export const NO_CALLS: Pick<LastCalls, "begin" | "follow" | "take" | "giveBack"> = {
  begin: () => () => {},
  follow: (_, work) => work(),
  take: () => [],
  giveBack: () => {},
};

/** Each client has its own, so that nobody's calls are told with somebody else's key. */
export class LastCalls {
  private kept: string[] = [];

  begin(what: Kind | { method: string; path: string }, signal?: AbortSignal): Ending {
    const kind = typeof what === "string" ? what : kindOf(what);
    const began = performance.now();
    let isOver = false;
    return (error, answer, reason = signal?.reason) => {
      if (isOver) return;
      isOver = true;
      const end = error === undefined ? "ok" : endOf(error, reason);
      if (!end) return;
      // The API knows by itself of any other request that it answered.
      if (kind === "other" && (end === "ok" || end === "refused")) return;
      const id = (error instanceof APIError ? error.requestId : undefined) ?? answer?.headers.get("request-id") ?? "";
      const ms = Math.min(Math.round(performance.now() - began), LONGEST_MS);
      this.kept.push(`${kind};end=${end};ms=${ms}${REQUEST_ID.test(id) ? `;id=${id}` : ""}`);
      this.kept = this.kept.slice(-KEPT);
    };
  }

  /** Does a call, and keeps how it ended. */
  async follow<T>(kind: Kind, work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const end = this.begin(kind, signal);
    try {
      const result = await work();
      end();
      return result;
    } catch (error) {
      end(error);
      throw error;
    }
  }

  /** What the next request tells. Each call is told once. */
  take(): string[] {
    return this.kept.splice(0, TOLD);
  }

  /** The request that should have told it never arrived. */
  giveBack(told: string[]): void {
    this.kept = [...told, ...this.kept].slice(-KEPT);
  }
}
