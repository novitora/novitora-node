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
  /** Machine-readable code when the API sends one. */
  code?: string;
  /** Machine-readable reason on others, such as `URL_REFUSED` or `TOO_MANY_JOBS_IN_FLIGHT`. */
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
  /** Machine-readable code when the API sends one. */
  readonly code: string | undefined;
  /** Machine-readable reason when the API sends one (`URL_REFUSED`, `TOO_MANY_JOBS_IN_FLIGHT`, ...). */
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
/** 402 Payment Required; `reason` or `code` carries the API's reason. */
export class PaymentRequiredError extends APIError {
  override name = "PaymentRequiredError";
}
/** 403: the key may not do this. */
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
 * 429: too many requests a minute, the monthly allowance is used up, or (`reason` `TOO_MANY_JOBS_IN_FLIGHT`) the
 * account already has as many jobs queued or running as it may. Starting a job retries a 429 by itself when the wait
 * is a minute or less, so this reaches you only after those retries.
 */
export class RateLimitError extends APIError {
  override name = "RateLimitError";
  /** Seconds until the API accepts the next request, from `Retry-After`, when it sent one. */
  get retryAfter(): number | undefined {
    return retryAfterSeconds(this.headers);
  }
  /** For `TOO_MANY_JOBS_IN_FLIGHT`, the cap that was reached: `{ load, jobsInFlight, maxJobsInFlight }`. */
  get limit(): Record<string, unknown> | undefined {
    const body = this.body;
    const limit = typeof body === "object" && body !== null ? body.limit : undefined;
    return typeof limit === "object" && limit !== null ? (limit as Record<string, unknown>) : undefined;
  }
}
/** 5xx: something failed on Novitora's side. */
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
