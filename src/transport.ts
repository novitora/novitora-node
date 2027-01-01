// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { hexOf } from "./checksum.js";
import { oneLine } from "./clean.js";
import {
  AbortError,
  APIConnectionError,
  APIError,
  APITimeoutError,
  didNothing,
  FACTS,
  isBroken,
  NovitoraError,
  quoted,
  retryAfterSeconds,
} from "./errors.js";
import type { NovitoraEvent, openEvents } from "./events.js";
import { NO_CALLS, OVER } from "./last-calls.js";
import { checkNames } from "./options.js";
import { env, type FetchLike, inWebPage, runtime } from "./runtime.js";
import { VERSION } from "./version.js";
import { Watch, WORK, workOf } from "./watch.js";

export const DEFAULT_BASE_URL = "https://api.novitora.com";
const CHANGELOG = "https://novitora.com/docs/api/changelog";
const DEFAULT_TIMEOUT_MS = 60_000;
/** A timer cannot count further: with more it would ring at once. */
const LONGEST_TIMER_MS = 2 ** 31 - 1;
/** Three tries in all, and only here: nothing below repeats as well. */
export const TRIES = 3;
/** A longer pause goes to the caller: a daily limit can ask for hours. */
export const LONGEST_PAUSE_SECONDS = 60;
/** One request gets the first two. Waiting for a job goes on through a longer break, with all of them. */
const PAUSES_SECONDS = [1, 4, 8, 15, 30];
/** How long the library goes on where giving up costs more than waiting: for a job that runs, or `patient` below. */
export const PATIENCE_MS = 5 * 60_000;
/** Slower than this and an upload counts as stuck. It is what the API allows: we never give up before it does. */
const SLOWEST_BYTES_PER_MS = 16;
/** No answer of the API is nearly as big: files come as downloads. Without an end, one would fill the memory. */
const LARGEST_ANSWER = 64 * 1024 * 1024;
/** What was said to be outdated. Once in a program's life, however many clients it makes. */
const warned = new Set<string>();

export interface ClientOptions {
  /**
   * Your API key, or a function that gives one when it is needed (for a pass or an app sign-in that is renewed).
   * `NOVITORA_API_KEY` from the environment when left out. `null` for the calls that need none.
   */
  apiKey?: string | null | (() => string | Promise<string>) | undefined;
  /** Another address, for a proxy or a test. It may have a path. `NOVITORA_BASE_URL`, then `https://api.novitora.com`. */
  baseURL?: string | undefined;
  /** Milliseconds one request may take, more than 0: 60 seconds. Uploads get more by their size, waiting calls their own. */
  timeout?: number | undefined;
  /** `false` never sends a request twice. Three tries in all when left out. */
  retries?: boolean | undefined;
  /** Another `fetch`, for tests or a connection of your own. */
  fetch?: FetchLike | undefined;
  /** Headers for every request to the API. */
  headers?: Record<string, string> | undefined;
  /** Your product's name and version, such as `my-plugin/1.2.0`. It stands before ours in `User-Agent`. */
  userAgent?: string | undefined;
  /**
   * Called with everything the library does: requests, repeats, progress, a job's status. What it throws changes nothing.
   * `NOVITORA_LOG=debug` in the environment writes the same as lines to the standard error output.
   */
  onEvent?: ((event: NovitoraEvent) => void) | undefined;
  /**
   * `false`: requests no longer say how the ones before them ended. The README names all that they say otherwise.
   */
  telemetry?: boolean | undefined;
  /** Allows an API key in a web page. Leave it off: every visitor could copy it. Give the page a pass instead. */
  dangerouslyAllowBrowser?: boolean | undefined;
}

export interface RequestOptions {
  /** Stops the request. A job that has started goes on. */
  signal?: AbortSignal | undefined;
  /** Milliseconds this request may take. */
  timeout?: number | undefined;
  /**
   * Milliseconds for all of the call, more than 0: sending, repeats and waiting together, and for a download until its
   * last byte is here. When they are over you get an `APITimeoutError`, with the job on it if one has started, and with
   * the repeat key. In a list it counts for each page.
   */
  maxTotal?: number | undefined;
  /** `false` never sends this request twice. */
  retries?: boolean | undefined;
  /** Names this piece of work, so that a repeat never does it twice. A new one for each call when left out. */
  idempotencyKey?: string | undefined;
  headers?: Record<string, string> | undefined;
}

const CLIENT_OPTIONS = {
  apiKey: true,
  baseURL: true,
  timeout: true,
  retries: true,
  fetch: true,
  headers: true,
  userAgent: true,
  onEvent: true,
  telemetry: true,
  dangerouslyAllowBrowser: true,
} satisfies Record<keyof ClientOptions, true>;
const REQUEST_OPTIONS = {
  signal: true,
  timeout: true,
  maxTotal: true,
  retries: true,
  idempotencyKey: true,
  headers: true,
} satisfies Record<keyof RequestOptions, true>;

export const checkRequestOptions = (options: RequestOptions): void => checkNames(options, REQUEST_OPTIONS);

export type QueryValue = string | number | boolean | null | undefined;

export interface CallSpec {
  method: string;
  /** A path on the API's address, or the whole address of an upload or a result, which never gets the key. */
  path: string;
  query?: object | undefined;
  json?: unknown;
  body?: Blob | Uint8Array;
  headers?: Record<string, string> | undefined;
  /** False for calls that need no key. */
  auth?: boolean;
  /** The call takes a repeat key, so it can always be sent again. */
  takesKey?: boolean;
  /** `"refused"`: doing it twice would matter, so it is sent again only when the API said it did nothing. */
  repeat?: "always" | "refused";
  /** An answer without a body is fine. Usually it is only after a DELETE. */
  mayBeEmpty?: boolean;
  /** One of many that belong together. While the API says when to come back, that is no failure and counts as no try. */
  patient?: boolean;
  /** Seconds the API may hold the answer. They come on top of the time limit. */
  hold?: number;
  /** Of whoever repeats this request itself, and so also says when it is over. */
  watch?: Watch;
  /** Which try this is, for a call whose repeats are counted outside. */
  attempt?: number;
  /** A step of something bigger, such as one part of an upload, that is told of as a whole (`calls`). */
  isStep?: boolean;
}

/** What a header can hold. */
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9a-z-]+$/;
const HEADER_VALUE = /^[\t\x20-\x7e\x80-\xff]*$/;
const WHOLE_ADDRESS = /^https?:\/\//i;
const ADDRESS = /^https?:\/\/(\[[^\]/]+\]|[^/?#@:\s]+)(:\d+)?(\/[^?#\s]*)?$/i;

/** One part of an address. */
export const segment = (value: string): string => {
  if (typeof value === "string" && value && value !== "." && value !== "..") {
    try {
      return encodeURIComponent(value);
    } catch {
      // Half a letter, which no address can hold.
    }
  }
  throw new NovitoraError(`This is not an id or a name: ${JSON.stringify(value)}`);
};

export const sleep = (ms: number, signal?: AbortSignal): Promise<void> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const waiting = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, Math.min(ms, LONGEST_TIMER_MS));
  });
  return orStopped(waiting, signal).finally(() => clearTimeout(timer));
};

/** Stops when one of the two does. */
export const either = (one: AbortSignal | undefined, other: AbortSignal): AbortSignal =>
  one ? AbortSignal.any([one, other]) : other;

/** Waits for the work, but no longer than until `signal` stops it. For what does not listen to a signal itself. */
export const orStopped = <T>(work: T | PromiseLike<T>, signal: AbortSignal | undefined): Promise<T> => {
  const working = Promise.resolve(work);
  if (!signal) return working;
  return new Promise((resolve, reject) => {
    const stop = () => reject(new AbortError());
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
    working.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
};

/** In the options of a call with `maxTotal`: looks whether its time is over. */
const CLOCK: unique symbol = Symbol("novitora.clock");

/** The clock of a call with `maxTotal`. It stops the work as the caller's own `signal` does. */
export interface Clock {
  options: RequestOptions;
  /** When the time is over, as `performance.now()` counts. */
  end: number;
  stop: () => void;
  /** The error for the caller: a stop that came from this clock is a time that ran out. */
  why: (error: unknown) => unknown;
}

export const clockOf = (total: number, { maxTotal: _, ...options }: RequestOptions): Clock => {
  checkTime("maxTotal", total);
  const over = new AbortController();
  const end = performance.now() + total;
  let rang = false;
  const ring = () => {
    rang ||= !options.signal?.aborted;
    over.abort(OVER);
  };
  const timer = setTimeout(ring, Math.min(total, LONGEST_TIMER_MS));
  /** A program that was busy with something else has not heard the timer yet. */
  const check = () => {
    if (performance.now() >= end) ring();
  };
  return {
    options: { ...options, signal: either(options.signal, over.signal), [CLOCK]: check } as RequestOptions,
    end,
    stop: () => clearTimeout(timer),
    why: (error) => {
      if (!rang || !(error instanceof AbortError)) return error;
      const more = error.message === new AbortError().message ? "" : ` ${error.message}`;
      const late = new APITimeoutError(`The ${total / 1000} seconds of \`maxTotal\` are over.${more}`);
      for (const fact of ["job", "batch", "idempotencyKey", FACTS] as const) {
        const known = Object.getOwnPropertyDescriptor(error, fact);
        if (known) Object.defineProperty(late, fact, known);
      }
      return late;
    },
  };
};

/** Does the work within `maxTotal`, when there is one. The work gets options without it, and when its time is over. */
export const within = async <T, O extends RequestOptions>(
  options: O,
  work: (options: O, end: number) => Promise<T>,
): Promise<T> => {
  if (options.maxTotal === undefined) return work(options, Number.POSITIVE_INFINITY);
  const clock = clockOf(options.maxTotal, options);
  try {
    return await work(clock.options as O, clock.end);
  } catch (error) {
    throw clock.why(error);
  } finally {
    clock.stop();
  }
};

/**
 * Milliseconds until the next try, or undefined when the caller has to decide. `tried` counts from 1. Whoever is patient
 * looks at the whole time instead of at one pause.
 */
export const pauseBefore = (tried: number, headers?: Headers, patient = false): number | undefined => {
  const asked = headers ? retryAfterSeconds(headers) : undefined;
  if (asked !== undefined) {
    const least = Math.max(1, asked); // "at once" would only make a storm of tries
    // A bit more by chance, never less: many callers told the same second must not all come back in it.
    return asked > LONGEST_PAUSE_SECONDS && !patient
      ? undefined
      : least * 1000 + Math.random() * Math.max(250, least * 100);
  }
  const usual = PAUSES_SECONDS[Math.min(tried, PAUSES_SECONDS.length) - 1] as number;
  return usual * 1000 * (0.75 + Math.random() * 0.5);
};

/** Refuses what no timer can count, and what would make every request fail. */
const checkTime = (name: string, value: number): number => {
  if (typeof value !== "number" || !(value > 0) || value === Number.POSITIVE_INFINITY)
    throw new NovitoraError(`${name} is a number of milliseconds, more than 0.`);
  return value;
};

/** Does a piece of work, and puts its repeat key on the error when it fails. */
export const keyed = async <T>(key: string | undefined, work: () => Promise<T>): Promise<T> => {
  try {
    return await work();
  } catch (error) {
    if (key !== undefined && error instanceof NovitoraError) error.idempotencyKey = key;
    throw error;
  }
};

/** Does a piece of work of several requests within `maxTotal` and under one repeat key, which the work gets with its options. */
export const asPiece = <T, O extends RequestOptions>(
  client: Transport,
  options: O,
  work: (own: O & { idempotencyKey: string }, end: number) => Promise<T>,
): Promise<T> => {
  const key = repeatKeyOf(options);
  return within(client.asOne(options), (own, end) => keyed(key, () => work({ ...own, idempotencyKey: key }, end)));
};

type Opened = ReturnType<typeof openEvents>;

export class Transport {
  readonly baseURL: string;
  /** How the calls before this one ended. */
  readonly calls: typeof NO_CALLS;
  // Really private: whoever prints the client must not print the key.
  readonly #apiKey: ClientOptions["apiKey"];
  readonly #headers: Record<string, string>;
  /** The key that was sent last, so that it is never repeated from an answer. */
  /** The last keys that went out, the newest first: a function can give another one each time. */
  #sent: string[] = [];
  private readonly timeout: number;
  private readonly retries: boolean;
  private readonly fetch: FetchLike;
  private readonly userAgent: string;
  private readonly guarded: boolean;
  /** Undefined when nobody wants to know what happens. */
  readonly #events: Opened;

  constructor(options: ClientOptions = {}) {
    checkNames(options, CLIENT_OPTIONS);
    const given = options.apiKey === undefined ? env("NOVITORA_API_KEY") : options.apiKey;
    this.#apiKey = typeof given === "function" ? given : textOf(given);
    const address = options.baseURL ?? env("NOVITORA_BASE_URL");
    // The docs write addresses with /v1 at the end, and every path here begins with it. Ours with http:// is a slip, and
    // would send the key in the open.
    this.baseURL = (address ?? DEFAULT_BASE_URL)
      .replace(/\/+$/, "")
      .replace(/\/v1$/, "")
      .replace(/^http:(?=\/\/([^/]+\.)?novitora\.com([:/]|$))/i, "https:");
    // Browsers of before 2024 have no `canParse`.
    if (!ADDRESS.test(this.baseURL) || URL.canParse?.(this.baseURL) === false) {
      // Without the address: it may have a password in it.
      throw new NovitoraError(
        "baseURL has to be a whole address, such as https://gateway.example.com/novitora, " +
          "without a name or a password in it.",
      );
    }
    this.timeout = checkTime("timeout", options.timeout ?? DEFAULT_TIMEOUT_MS);
    this.retries = options.retries ?? true;
    const chosen = options.fetch ?? runtime.fetch;
    if (!chosen) throw new NovitoraError("There is no fetch here: pass one as `fetch`.");
    this.fetch = chosen;
    this.#headers = options.headers ?? {};
    this.userAgent = [options.userAgent, `novitora-node/${VERSION}${runtime.surroundings?.() ?? ""}`]
      .filter(Boolean)
      .join(" ");
    this.calls = (options.telemetry !== false && !inWebPage() && runtime.calls?.()) || NO_CALLS;
    this.guarded = inWebPage() && !options.dangerouslyAllowBrowser;
    if (typeof this.#apiKey === "string") this.checkKey(this.#apiKey);
    const { onEvent } = options;
    if (onEvent !== undefined && typeof onEvent !== "function")
      throw new NovitoraError("onEvent is a function that takes an event.");
    if (onEvent && !runtime.events)
      throw new NovitoraError('For onEvent a web page or a Worker needs one more line: import "@novitora/sdk/events";');
    this.#events = runtime.events?.(onEvent);
  }

  private checkKey(key: string): void {
    // Without the key: an error is often kept in a log.
    if (/[^\x21-\x7e]/.test(key)) {
      throw new NovitoraError("The API key has a space, a line break or another character that no key has.");
    }
    if (this.guarded && /^nvt_(?!tmp_)/.test(key)) {
      throw new NovitoraError(
        "An API key does not belong in a web page: every visitor could copy it. Make a pass on your server " +
          "(`passes.create()`) and give the page its token.",
      );
    }
    // The only thing the library reads in a key: this kind works in a customer's own network, nowhere else.
    if (/^nvt_[a-z0-9]+_self_/.test(key) && this.baseURL === DEFAULT_BASE_URL) {
      throw new NovitoraError(
        "This key belongs to an API in your own network: pass its address as `baseURL` or set NOVITORA_BASE_URL.",
      );
    }
  }

  private async key(signal: AbortSignal | undefined): Promise<string> {
    const given = this.#apiKey;
    const key = typeof given === "function" ? textOf(await orStopped(given(), signal)) : given;
    if (!key) {
      throw new NovitoraError(
        "There is no API key: pass `apiKey` or set NOVITORA_API_KEY. Make one at https://novitora.com/account/api-keys.",
      );
    }
    if (key !== given) this.checkKey(key);
    this.#sent = [key, ...this.#sent.filter((one) => one !== key)].slice(0, 100);
    return key;
  }

  /** The options of a method, so that all requests it makes have the same number in the events. */
  asOne<Options extends object>(options: Options): Options {
    return !this.#events || workOf(options) ? options : { ...options, [WORK]: this.#events() };
  }

  /**
   * The address of an upload or a result, as the API gave it. Whoever knows it has the file, so no error quotes it. One
   * with plain http counts too: an API in a network of its own can have a storage like that.
   */
  link(given: unknown): string {
    if (typeof given === "string") {
      try {
        const whole = WHOLE_ADDRESS.test(given);
        const { href, username, password } = new URL(whole ? given : this.baseURL + given);
        // One of the API's own begins with a slash, and leads to no place above the API.
        const isInside = /^\/(?!\/)/.test(given) && href.startsWith(new URL(`${this.baseURL}/`).href);
        if (whole ? !username && !password : isInside) return given;
      } catch {
        // Said below.
      }
    }
    throw new NovitoraError("The API gave an address for a file that cannot be used.");
  }

  /** The text of an answer. A server that shows what it was sent would show the key as well. */
  private async text(response: Response): Promise<string> {
    // A `fetch` of the caller's may bring no body, or one that is no stream of the web.
    const reader = response.body?.getReader?.();
    if (!reader) return this.hide(await response.text());
    const decoder = new TextDecoder();
    let text = "";
    for (let size = 0; ; ) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > LARGEST_ANSWER) {
        await reader.cancel().catch(() => {});
        throw new APIConnectionError("An answer came that is too big to be the API's.");
      }
      text += decoder.decode(value, { stream: true });
    }
    return this.hide(text + decoder.decode());
  }

  private hide(text: string): string {
    return this.#sent.reduce((rest, key) => (key.length < 8 ? rest : rest.replaceAll(key, "[API key]")), text);
  }

  /** The body of an error: JSON when it can be read as that, text otherwise. */
  private async readAnswer(response: Response): Promise<unknown> {
    const text = await this.text(response);
    try {
      return JSON.parse(text);
    } catch {
      return text || undefined;
    }
  }

  /**
   * The API answers with an object, or where it has nothing to say, as after a DELETE, with 204 and nothing. Anything
   * else comes from something in between, such as the sign-in page of a network, and nobody knows whether the request
   * ever got there.
   */
  async readObject(response: Response, mayBeEmpty = false): Promise<unknown> {
    const text = await this.text(response);
    if (response.status === 204 && mayBeEmpty) return undefined;
    let answer: unknown;
    try {
      answer = JSON.parse(text);
    } catch {
      // Said below.
    }
    if (typeof answer === "object" && answer !== null && !Array.isArray(answer)) return answer;
    throw new Error(`this came instead of the API's answer: ${quoted(text)}`);
  }

  /** False when the caller has switched repeats off. */
  repeats(options: RequestOptions): boolean {
    return options.retries ?? this.retries;
  }

  /** A `fetch` of the caller's was promised text or a Blob. Every other takes bytes too, which need no second copy. */
  get takesBytes(): boolean {
    return this.fetch === runtime.fetch;
  }

  private address(call: CallSpec): { url: string; own: boolean } {
    const whole = WHOLE_ADDRESS.test(call.path);
    const url = new URL(whole ? call.path : `${this.baseURL}/${call.path.replace(/^\/+/, "")}`);
    for (const [name, value] of Object.entries((call.query ?? {}) as Record<string, QueryValue | QueryValue[]>)) {
      if (value === undefined || value === null) continue;
      url.searchParams.set(name, Array.isArray(value) ? value.join(",") : String(value));
    }
    return { url: url.href, own: !whole };
  }

  /**
   * Sends a request, reads its answer with `read`, and repeats both when that is safe: three tries in all.
   * `read` that takes its time (a download) calls `opened()` first, which ends the time limit. It hears how many tries
   * it took to get here.
   */
  send<T>(
    call: CallSpec,
    options: RequestOptions,
    read: (response: Response, opened: () => void, tried: number) => Promise<T>,
  ): Promise<T> {
    if (options.maxTotal !== undefined) return within(options, (own) => this.send(call, own, read));
    // One key for the call as a whole, so all its tries are the same piece of work.
    const key = call.takesKey ? repeatKeyOf(options) : undefined;
    return keyed(key, async () => {
      const watch = call.watch ?? new Watch(this.asOne(options));
      const end = call.isStep ? undefined : this.calls.begin(call, options.signal);
      let failure: unknown;
      try {
        return await this.tries(call, options, read, key, watch);
      } catch (error) {
        failure = error;
        throw error;
      } finally {
        if (!call.watch) watch.end(failure);
        end?.(failure, watch.answer);
      }
    });
  }

  private async tries<T>(
    call: CallSpec,
    options: RequestOptions,
    read: (response: Response, opened: () => void, tried: number) => Promise<T>,
    key: string | undefined,
    watch: Watch,
  ): Promise<T> {
    checkRequestOptions(options);
    const { url, own } = this.address(call);
    const body = (call.body as Blob | undefined) ?? (call.json === undefined ? undefined : jsonOf(call.json));
    const headers = lower(own ? [this.#headers, options.headers, call.headers] : [call.headers]);
    if (call.json !== undefined) headers["content-type"] = "application/json";
    if (key !== undefined) headers["idempotency-key"] = key;
    // Browsers ask the API for permission before they send a header of ours, so a page sends none.
    const isPage = inWebPage();
    if (!isPage) headers["user-agent"] = this.userAgent;
    // Only where the key goes: no other address hears which try this is, or how the calls before it ended.
    const tells = own && call.auth !== false && !isPage;
    // A slip, not a broken connection. Without the value: it can be a key of the caller's gateway.
    for (const [name, value] of Object.entries(headers)) {
      if (value === undefined) throw new NovitoraError(`The header ${JSON.stringify(name)} has no value.`);
      if (!HEADER_NAME.test(name) || !HEADER_VALUE.test(value))
        throw new NovitoraError(`The header ${JSON.stringify(name)} has a character that no header can hold.`);
    }
    const usual = checkTime("timeout", options.timeout ?? this.timeout);
    const { size, length = size ?? 0 } = (call.body ?? {}) as { size?: number; length?: number };
    const limit = Math.min(usual + (call.hold ?? 0) * 1000 + length / SLOWEST_BYTES_PER_MS, LONGEST_TIMER_MS);
    const tries = this.repeats(options) ? TRIES : 1;
    const always = call.takesKey || (call.repeat ?? "always") === "always";
    const began = performance.now();
    let mayBeDone = false; // by a try whose answer got lost

    for (let tried = 1, sent = call.attempt ?? 1; ; tried++, sent++) {
      if (options.signal?.aborted) throw new AbortError();
      if (own && call.auth !== false) headers.authorization = `Bearer ${await this.key(options.signal)}`;
      (options as { [CLOCK]?: () => void })[CLOCK]?.();
      if (options.signal?.aborted) throw new AbortError();
      const told = tells ? this.calls.take() : [];
      delete headers["novitora-last-call"];
      if (told.length > 0) headers["novitora-last-call"] = told.join(", ");
      if (tells && sent > 1) headers["novitora-attempt"] = String(Math.min(sent, 99));
      let isAnswered = false;
      const clock = new AbortController();
      const timer = setTimeout(() => clock.abort(), limit);
      const opened = () => clearTimeout(timer);
      const signal = either(options.signal, clock.signal);
      let pause: number | undefined;
      try {
        watch.sent(call.method, own ? call.path : "", url);
        // A redirect is never followed: it would take the key to wherever it leads.
        const response = await this.fetch(url, {
          method: call.method,
          headers,
          ...(body === undefined ? {} : { body }),
          signal,
          redirect: "manual",
        });
        isAnswered = true;
        if (own) this.warn(call, response.headers);
        watch.answer = response;
        if (response.ok) return await read(response, opened, tried);
        const answer = await this.readAnswer(response).catch(() => undefined);
        if (response.status === 404 && call.method === "DELETE" && mayBeDone) return undefined as T;
        const error = APIError.from(response.status, answer, response.headers);
        mayBeDone ||= isBroken(response.status);
        const isRefused = didNothing(response.status);
        const again =
          isRefused || ((isBroken(response.status) || (response.status === 409 && error.retryable)) && always);
        if (isRefused && call.patient && tries > 1 && retryAfterSeconds(response.headers) !== undefined) {
          const next = pauseBefore(tried, response.headers, true) as number;
          if (performance.now() - began + next < PATIENCE_MS) {
            pause = next;
            tried--; // it counts as no try
          }
        } else if (tried < tries && again) pause = pauseBefore(tried, response.headers);
        if (pause === undefined) throw error;
        watch.again(error, pause);
      } catch (cause) {
        if (options.signal?.aborted) throw new AbortError();
        if (cause instanceof NovitoraError) throw cause;
        const late = clock.signal.aborted;
        // What ran out of time has most likely arrived, and nothing is told twice.
        if (!isAnswered && !late) this.calls.giveBack(told);
        const { host } = new URL(url); // no more of it: a link to a result needs no key
        const error = late
          ? new APITimeoutError(`${host} did not answer within ${Math.round(limit) / 1000} seconds.`)
          : new APIConnectionError(`The connection to ${host} failed${runtime.reason(cause)}`, { cause });
        if (!always || tried >= tries) throw error;
        mayBeDone = true;
        pause = pauseBefore(tried) as number;
        watch.again(error, pause);
      } finally {
        clearTimeout(timer);
      }
      await sleep(pause, options.signal);
    }
  }

  /** A request whose answer is JSON, or nothing. */
  json<T>(call: CallSpec, options: RequestOptions = {}): Promise<T> {
    return this.send(call, options, async (response) => {
      // A part of an upload goes to a storage, whose answer has nothing for us.
      if (WHOLE_ADDRESS.test(call.path)) await this.text(response);
      else return (await this.readObject(response, call.mayBeEmpty ?? call.method === "DELETE")) as T;
      return undefined as T;
    });
  }

  /** Says once that something in a kind of call is outdated, or this version of the library as a whole. */
  private warn(call: CallSpec, headers: Headers): void {
    if (!headers.get("deprecation")) return;
    const path = call.path.replace(/\?.*/, "").replace(/\/[a-z]+_[A-Za-z0-9]+(?=\/|$)/g, "/{id}");
    const kind = `${call.method} ${path}`;
    const page = headers.get("link")?.match(/<(https:\/\/[^<>\s]+)>;[^,]*\brel="?deprecation\b/i)?.[1] ?? CHANGELOG;
    // A page of its own is about one thing, whatever call it comes with.
    const thing = page === CHANGELOG ? kind : page;
    if (warned.has(thing)) return;
    warned.add(thing);
    const end = headers.get("sunset");
    console.warn(
      oneLine(
        `Novitora: something in ${kind} is outdated${end ? ` and stops working on ${end}` : ""}. See ${page}. ` +
          `It was sent by ${this.userAgent}.`,
      ),
    );
  }
}

/** All of them as one. Names that differ only in upper and lower case are the same header, and the last one counts. */
const lower = (all: (Record<string, string> | undefined)[]): Record<string, string> =>
  Object.fromEntries(
    all.flatMap((one) => Object.entries(one ?? {})).map(([name, value]) => [name.toLowerCase(), value]),
  );

const isText = (value: unknown): value is string => typeof value === "string";

/** A key as it was given, without what a file or a shell leaves around it. */
const textOf = (key: unknown): string | null | undefined => {
  if (isText(key)) return key.trim();
  if (key === null || key === undefined) return key;
  throw new NovitoraError("`apiKey` is a text, or a function that gives one.");
};

export const jsonOf = (value: unknown): string => {
  try {
    return JSON.stringify(value);
  } catch (cause) {
    throw new NovitoraError("A field has something in it that cannot be sent as JSON, such as itself or a BigInt.", {
      cause,
    });
  }
};

/**
 * The caller's repeat key, or a new one for a piece of work that has none. An empty key is a slip (a variable that was
 * not set), and without a key a repeat would cost twice.
 */
export const repeatKeyOf = ({ idempotencyKey: key }: RequestOptions): string => {
  if (key === undefined) return `sdk-${crypto.randomUUID()}`;
  if (typeof key !== "string" || !/^[\x20-\x7e]{1,255}$/.test(key) || !key.trim()) {
    throw new NovitoraError("idempotencyKey has to be 1 to 255 plain characters (ASCII).");
  }
  return key;
};

/** The key of an upload: made from the work's own key, the field, and the file's place in it. */
export const uploadKey = async (key: string, field: string, place: number): Promise<string> => {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([key, field, place])));
  return `sdk-${hexOf(new Uint8Array(digest))}`;
};
