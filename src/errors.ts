// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import type { JobStatus } from "./types.js";

/** Base class of every error this library throws, so one `instanceof` check catches them all. */
export class NovitoraError extends Error {
  override name = "NovitoraError";
}

/** The body of an API error response, as the API sends it. Fields beyond these are kept in `body`. */
export interface APIErrorBody {
  statusCode?: number;
  /** HTTP reason phrase, such as "Too Many Requests". */
  error?: string;
  /** Machine-readable code when an endpoint sends one in `code`. Most `/v1` refusals send `reason` instead. */
  code?: string;
  /**
   * Machine-readable reason on `/v1` refusals, such as `WALLET_EMPTY`, `KEY_HAS_NO_WALLET`, `INSUFFICIENT_SCOPE`,
   * `TOO_MANY_JOBS_IN_FLIGHT`, `MONTHLY_LIMIT_REACHED`, `CREDITS_UNAVAILABLE`, `UPLOAD_CHECKS_BUSY` or `URL_REFUSED`.
   */
  reason?: string;
  message?: string;
  [key: string]: unknown;
}

/**
 * The API answered with an error status (4xx or 5xx) or a redirect, which is never followed. Subclasses name the
 * common statuses.
 */
export class APIError extends NovitoraError {
  override name = "APIError";
  /** HTTP status code. */
  readonly status: number;
  /** Machine-readable code when an endpoint sends one in `code`. Most `/v1` refusals send `reason` instead. */
  readonly code: string | undefined;
  /**
   * Machine-readable reason when the API sends one (`WALLET_EMPTY`, `KEY_HAS_NO_WALLET`, `INSUFFICIENT_SCOPE`,
   * `TOO_MANY_JOBS_IN_FLIGHT`,
   * `MONTHLY_LIMIT_REACHED`, `CREDITS_UNAVAILABLE`, `UPLOAD_CHECKS_BUSY`, `URL_REFUSED`, ...).
   */
  readonly reason: string | undefined;
  /** The parsed JSON body, or the raw text when the body was not JSON. */
  readonly body: APIErrorBody | string | undefined;
  readonly headers: Headers;
  /** Identifies the request when you report a problem (Cloudflare's `cf-ray`). */
  readonly requestId: string | undefined;

  constructor(status: number, body: APIErrorBody | string | undefined, headers: Headers, message?: string) {
    super(message ?? APIError.describe(status, body));
    this.status = status;
    this.body = body;
    this.headers = headers;
    this.code = typeof body === "object" && typeof body?.code === "string" ? body.code : undefined;
    this.reason = typeof body === "object" && typeof body?.reason === "string" ? body.reason : undefined;
    this.requestId = requestIdOf(headers);
  }

  /** Seconds to wait before retrying, from `Retry-After`, when the API sent one (429 and 503). */
  get retryAfter(): number | undefined {
    return retryAfterSeconds(this.headers);
  }

  /**
   * Structured limit or wallet details on refusals that name them, such as `WALLET_EMPTY`
   * (`{ wallet, needed, balance, topUpUrl }`), `KEY_HAS_NO_WALLET` (`{ wallet, topUpUrl }`), `INSUFFICIENT_SCOPE`
   * (`{ scope, granted }`) or
   * `TOO_MANY_JOBS_IN_FLIGHT` (`{ load, jobsInFlight, maxJobsInFlight }`).
   */
  get limit(): Record<string, unknown> | undefined {
    const body = this.body;
    const limit = typeof body === "object" && body !== null ? body.limit : undefined;
    return typeof limit === "object" && limit !== null && !Array.isArray(limit)
      ? (limit as Record<string, unknown>)
      : undefined;
  }

  private static describe(status: number, body: APIErrorBody | string | undefined): string {
    if (typeof body === "object" && typeof body?.message === "string" && body.message)
      return `${status} ${body.message}`;
    if (typeof body === "string" && body.trim()) return `${status} ${body.trim().slice(0, 200)}`;
    return `${status} status code (no body)`;
  }

  /** The error class for a status, so callers can catch, say, every `RateLimitError`. */
  static from(status: number, body: APIErrorBody | string | undefined, headers: Headers): APIError {
    const reason = typeof body === "object" && body !== null ? body.reason : undefined;
    if (typeof reason === "string" && isImportReason(reason)) return new FileImportError(status, body, headers);
    const Subclass = STATUS_CLASSES[status] ?? (status >= 500 ? InternalServerError : APIError);
    return new Subclass(status, body, headers);
  }
}

/** 400: the request was malformed or an option is out of range. */
export class BadRequestError extends APIError {
  override name = "BadRequestError";
}
/** 401: the API key is missing, wrong or revoked, or a signed URL expired. */
export class AuthenticationError extends APIError {
  override name = "AuthenticationError";
}
/**
 * 402: the job cannot be paid for, so it is refused before it starts and nothing is charged.
 *
 * - `reason` `"WALLET_EMPTY"`: the key's API wallet does not have enough credits left for the job. `limit` carries
 *   `{ wallet: "api", needed, balance, topUpUrl }`: `limit.needed` is the fewest credits a job needs to start,
 *   `limit.balance` is what is left in the wallet, and `limit.topUpUrl` is where an admin adds credits. Answered only
 *   while API jobs are paid for from the API wallet.
 */
export class PaymentRequiredError extends APIError {
  override name = "PaymentRequiredError";
}
/**
 * 403: the key may not make this call.
 *
 * - `reason` `"INSUFFICIENT_SCOPE"`: the key does not hold the scope the call needs (`read`, `convert`, `operations`,
 *   `files:delete` or `webhooks`). `limit` carries `{ scope, granted }`: a team member adds the scope to the key, or
 *   makes a key that has it, at https://novitora.com/account/api-keys. Nothing was charged; retrying with the same key
 *   gets the same answer.
 * - `reason` `"KEY_HAS_NO_WALLET"`: the key spends no API wallet, because it was made before API wallets, its maker
 *   left the team, or the team was deleted. `limit` carries `{ wallet: "api", topUpUrl }`: make a new key as a current
 *   member of a team with an API wallet at `limit.topUpUrl`. Answered only while API jobs are paid for from the API
 *   wallet.
 */
export class PermissionDeniedError extends APIError {
  override name = "PermissionDeniedError";
}
/** 404: unknown job, expired result, a conversion pair the API does not offer, or a key with no API wallet on `credits.retrieve()`. */
export class NotFoundError extends APIError {
  override name = "NotFoundError";
}
/** 409: the job has not finished yet (deleting a running job's files). */
export class ConflictError extends APIError {
  override name = "ConflictError";
}
/** 413: the file is larger than the key's size limit. */
export class PayloadTooLargeError extends APIError {
  override name = "PayloadTooLargeError";
}
/** 415: the file's bytes are not the format its name or the `from` format says. */
export class UnsupportedMediaTypeError extends APIError {
  override name = "UnsupportedMediaTypeError";
}
/** 422: the file was read but cannot be converted as asked. */
export class UnprocessableEntityError extends APIError {
  override name = "UnprocessableEntityError";
}
/**
 * 429: too many calls. On a job-start request nothing was started; check `reason` to tell the refusals apart. Each
 * sends `Retry-After` (`retryAfter`, in seconds):
 *
 * - `"TOO_MANY_JOBS_IN_FLIGHT"`: the account already has as many jobs queued or running as it may. `limit` carries
 *   `{ load, jobsInFlight, maxJobsInFlight }`, where `load` is `"all"`, `"heavy"` or `"gpu"`.
 * - `"MONTHLY_LIMIT_REACHED"`: the account has used its API calls for the month and may call again on the first of the
 *   next month (UTC). Answered only until API jobs are paid for from the API wallet.
 * - `undefined` (no `reason`): over the key's calls this minute.
 *
 * Starting a job retries a 429 automatically when `Retry-After` is 60 seconds or less, so this reaches you once those
 * retries run out or immediately when `Retry-After` is longer.
 */
export class RateLimitError extends APIError {
  override name = "RateLimitError";
}
/**
 * 5xx: something failed or was temporarily unavailable on Novitora's side.
 *
 * When a job-start request answers `status === 503`, nothing was started and the client retries automatically
 * (honouring `Retry-After` up to 60 seconds), so this reaches you once those retries run out or immediately when
 * `Retry-After` is longer (a 503 during `jobs.wait()` polling arrives after the job was already accepted):
 *
 * - `reason` `"CREDITS_UNAVAILABLE"`: the key's API wallet could not be checked just then, so nothing was held or
 *   charged; retry after `retryAfter` (60 seconds). Answered only while API jobs are paid for from the API wallet.
 * - `reason` `"UPLOAD_CHECKS_BUSY"`: every reader that checks uploaded files is in use, so the file has not been
 *   checked yet; retry after `retryAfter` seconds (it can be refused again while they stay busy).
 * - Another reason or `undefined` (no `reason`): a service the API needs was busy or could not be reached; try again
 *   shortly.
 */
export class InternalServerError extends APIError {
  override name = "InternalServerError";
}

const STATUS_CLASSES: Record<number, typeof APIError> = {
  400: BadRequestError,
  401: AuthenticationError,
  402: PaymentRequiredError,
  403: PermissionDeniedError,
  404: NotFoundError,
  409: ConflictError,
  413: PayloadTooLargeError,
  415: UnsupportedMediaTypeError,
  422: UnprocessableEntityError,
  429: RateLimitError,
};

/** Whether a `reason` is one of the API's failures to import a file from `fileUrl`. */
const isImportReason = (reason: string): boolean => reason.startsWith("URL_") || reason === "IMPORT_FAILED";

/**
 * The API could not fetch the file at `fileUrl`, so nothing was converted. `reason` says why:
 * `URL_REFUSED` (not a public https address), `URL_UNREACHABLE`, `URL_HTTP_ERROR`, `URL_WRONG_TYPE`, `URL_TIMEOUT`,
 * `URL_TOO_MANY_REDIRECTS`, `URL_EMPTY`, `URL_DRIVE_CONFIRMATION` (a Google Drive file too large to share without
 * a confirmation page), `URL_TOO_LARGE` (413) or `IMPORT_FAILED` (500). The API may add reasons; `message` is
 * safe to show.
 */
export class FileImportError extends APIError {
  override name = "FileImportError";
}

/** The request never got an answer: a network failure, DNS, TLS, or the connection dropped. */
export class APIConnectionError extends NovitoraError {
  override name = "APIConnectionError";
  constructor(message = "Connection error.", options?: { cause?: unknown }) {
    super(message, options);
  }
}

/** The request took longer than the client's `timeout`. */
export class APIConnectionTimeoutError extends APIConnectionError {
  override name = "APIConnectionTimeoutError";
  constructor(message = "Request timed out.") {
    super(message);
  }
}

/** The caller aborted the request with its `AbortSignal`. */
export class APIUserAbortError extends NovitoraError {
  override name = "APIUserAbortError";
  constructor(message = "Request was aborted.") {
    super(message);
  }
}

/** The conversion ran and failed. */
export class ConversionFailedError extends NovitoraError {
  override name = "ConversionFailedError";
  readonly fileId: string | undefined;
  /** Machine-readable reason when the API gives one (`PDF_ENCRYPTED`, `IMAGE_TOO_LARGE`, ...). */
  readonly reason: string | undefined;
  readonly job: JobStatus;

  constructor(job: JobStatus) {
    super(job.message ? `Conversion failed: ${job.message}` : "Conversion failed");
    this.job = job;
    this.fileId = job.fileId;
    this.reason = typeof job.reason === "string" ? job.reason : undefined;
  }
}

/**
 * `verifyWebhook()` refused a request: the signature header is missing or malformed, its timestamp is outside the
 * tolerance, or no signature matches the body and secret. Answer such a request with 400 and do not act on it.
 */
export class WebhookVerificationError extends NovitoraError {
  override name = "WebhookVerificationError";
}

/** The job was still running when the wait ran out. It keeps running: wait again with its `fileId`. */
export class JobTimeoutError extends NovitoraError {
  override name = "JobTimeoutError";
  readonly fileId: string;
  constructor(fileId: string, waitedMs: number) {
    super(
      `Job ${fileId} was still processing after ${Math.round(waitedMs / 1000)} s. Call jobs.wait("${fileId}") to keep waiting.`,
    );
    this.fileId = fileId;
  }
}

export const requestIdOf = (headers: Headers): string | undefined =>
  headers.get("x-request-id") ?? headers.get("cf-ray") ?? undefined;

/** `Retry-After` in seconds (delay-seconds or an HTTP date), or undefined when absent or unreadable. */
export const retryAfterSeconds = (headers: Headers, now = Date.now()): number | undefined => {
  const value = headers.get("retry-after");
  if (value === null || value.trim() === "") return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds);
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, (date - now) / 1000);
};
