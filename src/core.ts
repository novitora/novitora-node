// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import {
  APIConnectionError,
  APIConnectionTimeoutError,
  APIError,
  type APIErrorBody,
  APIUserAbortError,
  NovitoraError,
  requestIdOf,
  retryAfterSeconds,
} from "./errors.js";
import { VERSION } from "./version.js";

export const DEFAULT_BASE_URL = "https://api.novitora.com";
/** Per HTTP request. A conversion's own wait is set separately (see `ConvertParams.wait`). */
export const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;
export const DEFAULT_MAX_RETRIES = 2;
/** A `Retry-After` longer than this is not waited out: the error goes to the caller instead. */
const MAX_RETRY_AFTER_SECONDS = 60;
const INITIAL_RETRY_DELAY_SECONDS = 0.5;
const MAX_RETRY_DELAY_SECONDS = 8;

export interface ClientOptions {
  /** Your API key from novitora.com/account. Defaults to the `NOVITORA_API_KEY` environment variable. */
  apiKey?: string | null;
  /** Defaults to the `NOVITORA_BASE_URL` environment variable, then `https://api.novitora.com`. */
  baseURL?: string;
  /** Milliseconds each HTTP request may take, 5 minutes by default. */
  timeout?: number;
  /** How many times a failed request that is safe to repeat is retried, 2 by default. */
  maxRetries?: number;
  /** A `fetch` implementation, for tests or custom agents. Defaults to the global `fetch`. */
  fetch?: typeof fetch;
  /** Extra headers sent with every request. */
  defaultHeaders?: Record<string, string>;
  /**
   * Allows an API key in a browser. Leave it off: anyone who opens the page can read the key, and the
   * API is meant to be called from servers. Call it from your server instead.
   */
  dangerouslyAllowBrowser?: boolean;
}

export interface RequestOptions {
  signal?: AbortSignal;
  /** Overrides the client's per-request timeout, in milliseconds. */
  timeout?: number;
  /** Overrides the client's `maxRetries`. */
  maxRetries?: number;
  headers?: Record<string, string>;
}

export interface APIResponse<T> {
  data: T;
  response: Response;
  requestId: string | undefined;
}

/** When a request may be sent again after a failure. */
export type RetryPolicy =
  /** GET and DELETE: repeating them changes nothing, so network errors, 408, 429 and 5xx retry. */
  | "idempotent"
  /**
   * Starting a conversion: only refusals made before any work began (429 and 503) retry. A network
   * error or another 5xx may come after the job started, and sending it again would run it twice.
   */
  | "refusals-only";

interface InternalRequest {
  method: "GET" | "POST" | "DELETE";
  /** A path on the base URL, or an absolute URL (a signed URL). */
  path: string;
  query?: Record<string, string | number | undefined>;
  /** A multipart form, or a value sent as JSON. */
  body?: FormData | { json: unknown };
  /** False for signed URLs and public endpoints: no `x-api-key` is sent. */
  auth: boolean;
  retry: RetryPolicy;
  /** Statuses that are an answer for this call, not an error (a failed conversion's 422). */
  acceptStatus?: number[];
}

const readEnv = (name: string): string | undefined => {
  try {
    const value = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.[name];
    return value?.trim() ? value.trim() : undefined;
  } catch {
    return undefined;
  }
};

const isBrowser = (): boolean =>
  typeof (globalThis as { window?: unknown }).window !== "undefined" &&
  typeof (globalThis as { document?: unknown }).document !== "undefined";

const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new APIUserAbortError());
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new APIUserAbortError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });

export { sleep };

const retryableStatus = (policy: RetryPolicy, status: number): boolean => {
  if (policy === "refusals-only") return status === 429 || status === 503;
  return status === 408 || status === 429 || (status >= 500 && status !== 501);
};

/** Seconds to wait before attempt `retriesSoFar + 1`, or null when the server asks for longer than we wait. */
const retryDelaySeconds = (retriesSoFar: number, headers?: Headers): number | null => {
  const asked = headers ? retryAfterSeconds(headers) : undefined;
  if (asked !== undefined) return asked <= MAX_RETRY_AFTER_SECONDS ? asked : null;
  const backoff = Math.min(INITIAL_RETRY_DELAY_SECONDS * 2 ** retriesSoFar, MAX_RETRY_DELAY_SECONDS);
  return backoff * (1 - Math.random() * 0.25);
};

const parseBody = async (response: Response): Promise<unknown> => {
  const text = await response.text();
  if (!text) return undefined;
  const type = response.headers.get("content-type") ?? "";
  if (type.includes("json")) {
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
  return text;
};

export class APIClient {
  readonly apiKey: string | undefined;
  readonly baseURL: string;
  readonly timeout: number;
  readonly maxRetries: number;
  readonly fetch: typeof fetch;
  private readonly defaultHeaders: Record<string, string>;

  constructor(options: ClientOptions = {}) {
    this.apiKey = options.apiKey === null ? undefined : (options.apiKey ?? readEnv("NOVITORA_API_KEY"));
    this.baseURL = (options.baseURL ?? readEnv("NOVITORA_BASE_URL") ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.timeout = options.timeout ?? DEFAULT_TIMEOUT_MS;
    this.maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
    const globalFetch = typeof fetch === "function" ? fetch : undefined;
    const chosen = options.fetch ?? globalFetch;
    if (!chosen) throw new NovitoraError("No fetch implementation found: pass `fetch` in the client options.");
    this.fetch = chosen;
    this.defaultHeaders = { ...(options.defaultHeaders ?? {}) };
    if (this.apiKey && isBrowser() && !options.dangerouslyAllowBrowser) {
      throw new NovitoraError(
        "An API key in a browser is readable by anyone who opens the page. Call the Novitora API from " +
          "your server, or set dangerouslyAllowBrowser: true if this code never reaches a public page.",
      );
    }
  }

  /**
   * Resolves a path or a status URL from the API against the base URL. A relative path keeps the base URL's
   * own path (`https://gw.example/novitora` + `/v1/sign`), and one that starts with `//` stays on that host.
   */
  resolveURL(path: string, query?: Record<string, string | number | undefined>): URL {
    const url = /^https?:\/\//i.test(path) ? new URL(path) : new URL(path.replace(/^\/+/, ""), `${this.baseURL}/`);
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    return url;
  }

  private headersFor(request: InternalRequest, extra?: Record<string, string>): Headers {
    const headers = new Headers({ accept: "application/json", ...this.defaultHeaders, ...(extra ?? {}) });
    if (!isBrowser()) headers.set("user-agent", `novitora-node/${VERSION}`);
    if (request.auth) {
      if (!this.apiKey) {
        throw new NovitoraError(
          "No API key: pass apiKey to new Novitora() or set NOVITORA_API_KEY. Create a key at https://novitora.com/account/api-keys.",
        );
      }
      headers.set("x-api-key", this.apiKey);
    }
    return headers;
  }

  async request<T>(request: InternalRequest, options: RequestOptions = {}): Promise<APIResponse<T>> {
    const url = this.resolveURL(request.path, request.query);
    const apiOrigin = new URL(`${this.baseURL}/`).origin;
    if (request.auth && url.origin !== apiOrigin) {
      throw new NovitoraError(`The API key is only sent to ${apiOrigin}, not to ${url.origin}.`);
    }
    const headers = this.headersFor(request, options.headers);
    let body: FormData | string | undefined;
    if (request.body instanceof FormData) body = request.body;
    else if (request.body) {
      body = JSON.stringify(request.body.json);
      headers.set("content-type", "application/json");
    }
    const maxRetries = options.maxRetries ?? this.maxRetries;
    const timeout = options.timeout ?? this.timeout;

    for (let attempt = 0; ; attempt++) {
      if (options.signal?.aborted) throw new APIUserAbortError();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeout);
      const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;

      let response: Response;
      try {
        // A redirect is never followed: fetch would send x-api-key on to wherever it points.
        response = await this.fetch(url, {
          method: request.method,
          headers,
          body,
          signal,
          redirect: "manual",
        });
      } catch (error) {
        clearTimeout(timer);
        if (options.signal?.aborted) throw new APIUserAbortError();
        const timedOut = controller.signal.aborted;
        const failure = timedOut
          ? new APIConnectionTimeoutError()
          : new APIConnectionError(undefined, { cause: error });
        if (request.retry === "idempotent" && attempt < maxRetries) {
          await sleep((retryDelaySeconds(attempt) ?? 0) * 1000, options.signal);
          continue;
        }
        throw failure;
      }

      let answer: unknown;
      try {
        answer = await parseBody(response);
      } catch (error) {
        clearTimeout(timer);
        if (options.signal?.aborted) throw new APIUserAbortError();
        if (controller.signal.aborted) throw new APIConnectionTimeoutError();
        throw new APIConnectionError("The connection dropped while the answer was being read.", { cause: error });
      }
      clearTimeout(timer);

      if (response.ok || request.acceptStatus?.includes(response.status)) {
        return { data: answer as T, response, requestId: requestIdOf(response.headers) };
      }

      if (attempt < maxRetries && retryableStatus(request.retry, response.status)) {
        const delay = retryDelaySeconds(attempt, response.headers);
        if (delay !== null) {
          await sleep(delay * 1000, options.signal);
          continue;
        }
      }
      throw APIError.from(response.status, answer as APIErrorBody | string | undefined, response.headers);
    }
  }
}
