// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { oneLine, textIn } from "./clean.js";
import type { components } from "./generated/openapi.js";

type ErrorDetail = components["schemas"]["ErrorDetail"];
type JobObject = components["schemas"]["Job"];
type BatchObject = components["schemas"]["Batch"];
type JobWarning = components["schemas"]["JobWarning"];

/** Where an error keeps the names of its classes, the same place in every copy of this library. */
const KINDS = Symbol.for("novitora.kinds");
/** Where it keeps the request that failed, also the same in every copy. */
export const FACTS: unique symbol = Symbol.for("novitora.facts") as never;
interface Kind {
  readonly kind: string;
}

/** Base class of every error this library throws, so one `instanceof` check catches them all. */
export class NovitoraError extends Error {
  /** @internal */
  static readonly kind: string = "NovitoraError";
  /** The name of its class, also where a bundler has shortened that. */
  override name: string;
  /** The job this error is about, when one had already started. It goes on without you: `wait(job)` picks it up. */
  job?: JobObject;
  /** The same for a batch: `batches.wait(batch)` picks it up. */
  batch?: BatchObject;
  /**
   * The repeat key of the call that failed, yours or the one the library made. Nobody can tell whether a lost answer
   * stood for a job: make the same call again with this `idempotencyKey`, and it is done and paid once.
   */
  idempotencyKey?: string;
  /** For programs: the API's word for what went wrong, or the system's when it is about a file, such as `ENOENT`. */
  code?: string | undefined;

  constructor(message?: string, options?: ErrorOptions) {
    // Some of its words can come from somebody else: from a server, or from the name of a file.
    super(message === undefined ? undefined : oneLine(String(message)), options);
    const kinds: string[] = [];
    for (let one = new.target as unknown as Kind | null; one?.kind; one = Object.getPrototypeOf(one))
      if (Object.hasOwn(one, "kind")) kinds.push(one.kind);
    this.name = kinds[0] as string;
    Object.defineProperty(this, KINDS, { value: kinds });
  }
}

/**
 * A program can hold this library twice: once for `import` and once for `require`, or in two versions. Their classes are
 * not the same, so an error is known by the names of its classes. A class of your own is told apart as usual.
 */
Object.defineProperty(NovitoraError, Symbol.hasInstance, {
  value(this: Kind, value: unknown): boolean {
    if (!Object.hasOwn(this, "kind")) return Function.prototype[Symbol.hasInstance].call(this as never, value);
    const kinds = (value as { [KINDS]?: string[] } | null | undefined)?.[KINDS];
    return Array.isArray(kinds) && kinds.includes(this.kind);
  },
});

/**
 * How an answer begins that is none of the API's, for the text of an error. A page can hold a link that opens a file
 * without a key, and broken JSON the secret of a webhook. An error ends up in a log, so it repeats neither.
 */
export const quoted = (text: string): string => {
  if (/^\s*[[{]/.test(text)) return "JSON that cannot be used";
  const words = text
    .slice(0, 5000)
    .replace(/<(script|style)\b[\s\S]*?(<\/\1>|$)|<[^>]*(>|$)/gi, " ")
    .split(/\s+/)
    .map((word) => (/[/=]|[\w-]{25}/.test(word) ? "…" : word));
  return words.join(" ").trim().slice(0, 200) || (text ? "a page without words" : "nothing");
};

/** The API answered with an error status, or with a redirect, which is never followed. */
export class APIError extends NovitoraError {
  /** @internal */
  static override readonly kind: string = "APIError";
  /** The HTTP status. */
  readonly status: number;
  /** For programs, such as `unknown_option`. New codes can appear. */
  override readonly code: string | undefined;
  /** The field the error is about. */
  readonly param: string | undefined;
  /** True only when the same request can work later. */
  readonly retryable: boolean;
  /** The page that explains the code. */
  readonly docsUrl: string | undefined;
  /** Quote this when you write to us. */
  readonly requestId: string | undefined;
  /** Seconds until a good moment to try again, when the API said so. */
  readonly retryAfter: number | undefined;
  readonly headers: Headers;
  /** The whole answer: parsed JSON, or text when it was none. */
  readonly body: unknown;

  constructor(status: number, body: unknown, headers: Headers) {
    const detail = detailOf(body);
    super(
      textIn(detail?.message) ??
        `The API answered ${status}${typeof body === "string" && body ? `: ${quoted(body)}` : ""}`,
    );
    this.status = status;
    this.body = body;
    this.headers = headers;
    // Not in a log of the error: a redirect names its target there, and who knows what a strange answer holds?
    Object.defineProperty(this, "headers", { enumerable: false });
    if (!detail) Object.defineProperty(this, "body", { enumerable: false });
    this.code = textIn(detail?.code);
    this.param = textIn(detail?.param);
    this.retryable = typeof detail?.retryable === "boolean" ? detail.retryable : didNothing(status) || isBroken(status);
    this.docsUrl = textIn(detail?.docs_url);
    this.requestId = textIn(detail?.request_id) ?? requestIdOf(headers);
    this.retryAfter = retryAfterSeconds(headers);
  }

  /** The error class for a status, so you can catch, say, every `RateLimitError`. */
  static from(status: number, body: unknown, headers: Headers): APIError {
    const Subclass = STATUS_CLASSES[status] ?? (status >= 500 ? ServerError : APIError);
    return new Subclass(status, body, headers);
  }
}

/** The API, or something before it, turned the request away and did nothing. */
export const didNothing = (status: number): boolean => status === 425 || status === 429 || status === 503;
/** Something went wrong on the way or on our side, also in Cloudflare's own codes (520 to 530). It may be done or not. */
export const isBroken = (status: number): boolean => status === 408 || (status >= 500 && status !== 503);

/** 401: the key is wrong or over, or the pass has ended. */
export class AuthenticationError extends APIError {
  /** @internal */
  static override readonly kind: string = "AuthenticationError";
}
/** 402: no credits, a cap is reached, or the tool costs more than your `max_credits`. Nothing was charged. */
export class PaymentRequiredError extends APIError {
  /** @internal */
  static override readonly kind: string = "PaymentRequiredError";
}
/** 403: this key may not do that. */
export class PermissionDeniedError extends APIError {
  /** @internal */
  static override readonly kind: string = "PermissionDeniedError";
}
/** 404: not there, or not yours. */
export class NotFoundError extends APIError {
  /** @internal */
  static override readonly kind: string = "NotFoundError";
}
/** 409: not now, or you have deleted what this repeat asks for (`already_deleted`). */
export class ConflictError extends APIError {
  /** @internal */
  static override readonly kind: string = "ConflictError";
}
/** 400, 413, 415, 422: the request cannot work as it is. `param` names the field. */
export class InvalidRequestError extends APIError {
  /** @internal */
  static override readonly kind: string = "InvalidRequestError";
}
/** 429: too much at once, or a limit of the day is used up. `retryAfter` says when to come back. */
export class RateLimitError extends APIError {
  /** @internal */
  static override readonly kind: string = "RateLimitError";
}
/** 5xx: our fault. The job can have started all the same: `job` or `idempotencyKey` lead on. */
export class ServerError extends APIError {
  /** @internal */
  static override readonly kind: string = "ServerError";
}

const STATUS_CLASSES: Record<number, typeof APIError> = {
  400: InvalidRequestError,
  401: AuthenticationError,
  402: PaymentRequiredError,
  403: PermissionDeniedError,
  404: NotFoundError,
  409: ConflictError,
  413: InvalidRequestError,
  415: InvalidRequestError,
  422: InvalidRequestError,
  429: RateLimitError,
};

/** No answer: a network failure, or the connection broke. */
export class APIConnectionError extends NovitoraError {
  /** @internal */
  static override readonly kind: string = "APIConnectionError";
  constructor(message = "The connection failed.", options?: { cause?: unknown }) {
    super(message, options);
  }
}

/** The answer took longer than `timeout`, or the whole call longer than `maxTotal`. */
export class APITimeoutError extends APIConnectionError {
  /** @internal */
  static override readonly kind: string = "APITimeoutError";
  constructor(message = "The request took too long.") {
    super(message);
  }
}

/** You stopped it with your `signal`. */
export class AbortError extends NovitoraError {
  /** @internal */
  static override readonly kind: string = "AbortError";
  constructor(message = "Stopped by the caller.") {
    super(message);
  }
}

/** The job ended without a result: it failed, or somebody canceled it. It cost nothing. */
export class JobFailedError extends NovitoraError {
  /** @internal */
  static override readonly kind: string = "JobFailedError";
  override readonly job: JobObject;
  /** Why, for programs, such as `password_required`. New codes can appear. */
  override readonly code: string;
  readonly param: string | undefined;
  /** True only when the same request can work later. */
  readonly retryable: boolean;

  constructor(job: JobObject) {
    super(textIn(job.error?.message) ?? `The job ${job.id} ended as ${job.status}.`);
    this.job = job;
    this.code = textIn(job.error?.code) ?? (job.status === "canceled" ? "job_canceled" : "unknown");
    this.param = textIn(job.error?.param);
    this.retryable = job.error?.retryable ?? false;
  }
}

/**
 * The job is done, but with a warning that `failOnWarnings` names. It is paid as usual, and its result can be fetched:
 * `download(error.job)`.
 */
export class JobWarningError extends NovitoraError {
  /** @internal */
  static override readonly kind: string = "JobWarningError";
  override readonly job: JobObject;
  /** Those that made it an error. `job.warnings` has all of them. */
  readonly warnings: JobWarning[];

  constructor(job: JobObject, warnings: JobWarning[]) {
    super(warnings.map(({ code, message }) => `${message} (${code})`).join(" "));
    this.job = job;
    // Its link opens without a key, so a log of the error does not show it.
    Object.defineProperty(this, "job", { enumerable: false });
    this.warnings = warnings;
  }
}

/** `verifyWebhook()` refused a call. Answer it with 400 and do not act on it. */
export class WebhookVerificationError extends NovitoraError {
  /** @internal */
  static override readonly kind: string = "WebhookVerificationError";
}

export const requestIdOf = (headers: Headers): string | undefined =>
  textIn(headers.get("request-id") ?? headers.get("cf-ray"));

const detailOf = (body: unknown): Partial<ErrorDetail> | undefined => {
  const error = typeof body === "object" && body !== null ? (body as { error?: unknown }).error : undefined;
  return typeof error === "object" && error !== null ? (error as Partial<ErrorDetail>) : undefined;
};

/** `Retry-After` in seconds (a number or an HTTP date), or undefined when it is absent or unreadable. */
export const retryAfterSeconds = (headers: Headers): number | undefined => {
  const value = headers.get("retry-after")?.trim();
  if (!value) return undefined;
  if (/^\d+(\.\d+)?$/.test(value)) return Number(value);
  // By the clock of whoever answered: the one here can be wrong.
  const now = Date.parse(headers.get("date") ?? "") || Date.now();
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, (date - now) / 1000);
};
