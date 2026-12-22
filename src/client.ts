// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { APIClient, type ClientOptions, type RequestOptions, sleep } from "./core.js";
import { APIError, type APIErrorBody, ConversionFailedError, JobTimeoutError, NovitoraError } from "./errors.js";
import type {
  ConversionOptions,
  ConvertAcceptedResponse,
  ConvertCompletedResponse,
  CreditsResponse,
  DeleteFilesResponse,
  FormatsResponse,
  JobStatus,
  MetadataReport,
  Notice,
  OperationInfo,
  OperationName,
  OperationOptions,
  OperationsResponse,
  SignedUrl,
} from "./types.js";
import { extensionOf, prepareUpload, type Uploadable } from "./uploads.js";
import { Webhooks } from "./webhooks.js";

/** How long `convert()` and `jobs.wait()` wait for a job by default: 30 minutes. */
export const DEFAULT_WAIT_TIMEOUT_MS = 30 * 60 * 1000;
const FIRST_POLL_MS = 1000;
const MAX_POLL_MS = 5000;

export interface WaitOptions {
  /** Milliseconds to wait for the job before throwing `JobTimeoutError`. 30 minutes by default. */
  maxWait?: number;
  /** Milliseconds between status checks; by default it starts at 1 s and grows to 5 s. */
  pollInterval?: number;
}

/** The file to convert: send it (`file`), or let the API fetch it from its address (`fileUrl`). */
export type ConvertSource =
  | {
      /** The file: a path, a File or Blob, bytes, or a fetch Response. */
      file: Uploadable;
      /** The file name to send; defaults to the path's or File's name. Its extension is the default `from`. */
      filename?: string;
      fileUrl?: undefined;
    }
  | {
      /**
       * The file's https address, for the API to fetch instead of an upload: public addresses only, at most
       * 5 redirects and 30 seconds; Google Drive and Dropbox share links work. A failed fetch throws
       * `FileImportError`. The address's extension is the default `from`.
       */
      fileUrl: string | URL;
      file?: undefined;
      filename?: undefined;
    };

interface ConvertCommon {
  /** Per-conversion options; `formats.list()` says which ones a pair takes. */
  options?: ConversionOptions;
  /**
   * An https address that gets a POST when this job ends (`job.completed` or `job.failed`), on top of the key's
   * own webhook endpoints. Check each request with `verifyWebhook()`.
   */
  webhookUrl?: string;
  /** Signs this job's webhook requests: 16 to 256 visible ASCII characters. Without it they go unsigned. */
  webhookSecret?: string;
  /**
   * `true` (the default) waits for the result, polling past the API's own wait window when needed.
   * `false` returns as soon as the API answers: a `Conversion`, or a `PendingJob` to wait for later.
   */
  wait?: boolean | WaitOptions;
}

export type ConvertWithKeyParams = ConvertCommon &
  ConvertSource & {
    /** Target format, as an extension without the dot: "pdf", "webp", "mp3". */
    to: string;
    /** Source format. Defaults to the file name's (or address's) extension. */
    from?: string;
    signedUrl?: undefined;
  };

export type ConvertWithSignedUrlParams = ConvertCommon &
  ConvertSource & {
    /** A URL from `sign()`. It already names the formats and needs no API key. */
    signedUrl: string;
    to?: undefined;
    from?: undefined;
  };

export type ConvertParams = ConvertWithKeyParams | ConvertWithSignedUrlParams;

/** One file for an operation that takes several: the file alone, or with the name to send. */
export type OperationFile = Uploadable | { file: Uploadable; filename?: string };

/** What `operations.run()` takes. */
export type RunOperationParams<N extends OperationName = OperationName> = {
  /** The operation: `"merge"`, `"split"`, `"ocr"`, `"compress-pdf"`, `"compress-image"`, `"images-to-pdf"`, `"remove-metadata"`. */
  name: N;
  /** Its options, named as the API names them; `operations.list()` says which ones it takes. */
  options?: OperationOptions<N>;
  wait?: boolean | WaitOptions;
} & (
  | {
      /** The file, for an operation that takes one (`multipleFiles: false` in `operations.list()`). */
      file: Uploadable;
      filename?: string;
      files?: undefined;
    }
  | {
      /** The files, in order, for an operation that takes several (`merge`, `images-to-pdf`). */
      files: OperationFile[];
      file?: undefined;
      filename?: undefined;
    }
);

/** A job the API accepted but had not finished when it answered. Wait for it with `jobs.wait()`. */
export interface PendingJob {
  status: "processing";
  fileId: string;
  /** Where the job's status is read; for a signed URL it is signed too. */
  statusUrl: string;
  notice?: Notice;
  requestId: string | undefined;
}

/** A finished conversion and its result. */
export class Conversion {
  readonly status = "completed" as const;
  readonly fileId: string;
  /** The converted file's name, as the API named it. */
  readonly fileName: string;
  /** A time-limited (1 hour) link to the converted file. It needs no API key. */
  readonly downloadLink: string;
  /** A warning about the input, such as a damaged slide the result is missing. */
  readonly notice: Notice | undefined;
  /** What `remove-metadata` took out and what it left; other jobs have none. */
  readonly data: MetadataReport | undefined;
  readonly requestId: string | undefined;
  readonly #client: APIClient;

  constructor(
    client: APIClient,
    data: { fileId?: string; fileName?: string; downloadLink?: string; notice?: Notice; data?: MetadataReport },
    requestId?: string,
  ) {
    if (!data.downloadLink) throw new NovitoraError("The API reported a finished conversion without a download link.");
    this.#client = client;
    this.fileId = data.fileId ?? "";
    this.fileName = data.fileName ?? "converted";
    this.downloadLink = data.downloadLink;
    this.notice = data.notice;
    this.data = data.data;
    this.requestId = requestId;
  }

  /** Downloads the converted file. The link expires an hour after the conversion finished. */
  async download(options: { signal?: AbortSignal } = {}): Promise<Response> {
    const response = await this.#client.fetch(this.downloadLink, { signal: options.signal });
    if (!response.ok) {
      throw new NovitoraError(
        response.status === 403 || response.status === 404
          ? `The download link answered ${response.status}: it expires an hour after the conversion. Convert again for a new one.`
          : `The download link answered ${response.status}.`,
      );
    }
    return response;
  }

  /** The converted file's bytes. */
  async bytes(options: { signal?: AbortSignal } = {}): Promise<Uint8Array> {
    return new Uint8Array(await (await this.download(options)).arrayBuffer());
  }

  /**
   * Saves the converted file (Node.js, Bun and Deno). Streams it to disk, so large results never sit in
   * memory. Returns the path written.
   */
  async saveTo(path: string, options: { signal?: AbortSignal } = {}): Promise<string> {
    const response = await this.download(options);
    if (!response.body) throw new NovitoraError("The download had no body.");
    const [{ createWriteStream }, { Readable }, { pipeline }] = await Promise.all([
      import("node:fs"),
      import("node:stream"),
      import("node:stream/promises"),
    ]);
    await pipeline(
      Readable.fromWeb(response.body as import("node:stream/web").ReadableStream),
      createWriteStream(path),
    );
    return path;
  }

  toJSON() {
    return {
      status: this.status,
      fileId: this.fileId,
      fileName: this.fileName,
      downloadLink: this.downloadLink,
      ...(this.notice ? { notice: this.notice } : {}),
      ...(this.data ? { data: this.data } : {}),
    };
  }
}

const FORMAT = /^[a-z0-9][a-z0-9+_-]*$/;

const normalizeFormat = (format: string, label: string): string => {
  const value = format.trim().replace(/^\./, "").toLowerCase();
  if (!FORMAT.test(value))
    throw new NovitoraError(`"${format}" is not a format: pass an extension such as "pdf" for ${label}.`);
  return value;
};

const RESERVED_OPTION_NAMES = new Set(["file", "files", "fileUrl", "outputFormat", "webhookUrl", "webhookSecret"]);

const appendOptions = (form: FormData, options: object | undefined) => {
  for (const [name, value] of Object.entries(options ?? {})) {
    if (value === undefined || value === null) continue;
    if (RESERVED_OPTION_NAMES.has(name)) {
      throw new NovitoraError(`"${name}" is not a conversion option; pass it as its own parameter.`);
    }
    form.append(name, String(value));
  }
};

const waitOptionsOf = (wait: ConvertCommon["wait"]): WaitOptions | null =>
  wait === false ? null : wait === true || wait === undefined ? {} : wait;

const urlOf = (fileUrl: string | URL): URL => {
  try {
    return new URL(String(fileUrl));
  } catch {
    // The address is left out of the message: it can carry a token, and messages end up in logs.
    throw new NovitoraError("`fileUrl` is not an address: pass it as https://...");
  }
};

type JobAnswer =
  | ConvertCompletedResponse
  | ConvertAcceptedResponse
  | { status?: string; fileId?: string; message?: string; reason?: string };

/**
 * Starts a job (a conversion or an operation) and turns the API's answer into a `Conversion`, a `PendingJob`, or
 * the job's failure. Only refusals made before the job started (429 and 503) are retried: any other retry could
 * run a job twice.
 */
const startJob = async (
  client: APIClient,
  jobs: Jobs,
  request: { path: string; form: FormData; auth: boolean; wait: ConvertCommon["wait"] },
  options: RequestOptions,
): Promise<Conversion | PendingJob> => {
  const { data, response, requestId } = await client.request<JobAnswer>(
    {
      method: "POST",
      path: request.path,
      body: request.form,
      auth: request.auth,
      retry: "refusals-only",
      acceptStatus: [422, 502],
    },
    options,
  );

  // A file the API could not convert answers 422 with `status: "failed"` (502 before api 4.90.1). Any other 422 or
  // 502, such as the edge's own plain-text 502, is an ordinary API error.
  if (response.status === 422 || response.status === 502) {
    const failed = data as { status?: string; fileId?: string; message?: string; reason?: string } | string;
    if (typeof failed !== "object" || failed === null || failed.status !== "failed") {
      throw APIError.from(response.status, failed as APIErrorBody | string | undefined, response.headers);
    }
    throw new ConversionFailedError({ ...failed, statusCode: response.status, status: "failed" });
  }
  if (response.status === 200) return new Conversion(client, data as ConvertCompletedResponse, requestId);

  const accepted = data as ConvertAcceptedResponse;
  if (!accepted.fileId) throw new NovitoraError(`The API answered ${response.status} without a job id.`);
  const pending: PendingJob = {
    status: "processing",
    fileId: accepted.fileId,
    statusUrl: accepted.statusUrl ?? `/v1/jobs/${accepted.fileId}`,
    notice: accepted.notice,
    requestId,
  };
  const wait = waitOptionsOf(request.wait);
  if (!wait) return pending;
  return jobs.wait(pending.fileId, {
    ...wait,
    signal: options.signal,
    statusUrl: pending.statusUrl,
    notice: pending.notice,
  });
};

export class Jobs {
  readonly #client: APIClient;
  constructor(client: APIClient) {
    this.#client = client;
  }

  /** A job's status: processing, completed (with a download link) or failed. */
  async retrieve(fileId: string, options?: RequestOptions & { statusUrl?: string }): Promise<JobStatus> {
    const signed = options?.statusUrl ? this.#client.resolveURL(options.statusUrl).searchParams.has("sig") : false;
    const { data } = await this.#client.request<JobStatus>(
      {
        method: "GET",
        path: options?.statusUrl ?? `/v1/jobs/${encodeURIComponent(fileId)}`,
        auth: !signed,
        retry: "idempotent",
      },
      options,
    );
    return { ...data, fileId: data.fileId ?? fileId };
  }

  /**
   * Waits for a job and returns its result. Throws `ConversionFailedError` when the job failed, and
   * `JobTimeoutError` when it is still running after `maxWait` (the job keeps running).
   */
  async wait(
    fileId: string,
    options: WaitOptions & RequestOptions & { statusUrl?: string; notice?: Notice } = {},
  ): Promise<Conversion> {
    const started = Date.now();
    const maxWait = options.maxWait ?? DEFAULT_WAIT_TIMEOUT_MS;
    let interval = options.pollInterval ?? FIRST_POLL_MS;
    for (;;) {
      const job = await this.retrieve(fileId, options);
      if (job.status === "completed") return new Conversion(this.#client, { ...job, fileId, notice: options.notice });
      if (job.status === "failed") throw new ConversionFailedError({ ...job, fileId });
      const elapsed = Date.now() - started;
      if (elapsed >= maxWait) throw new JobTimeoutError(fileId, elapsed);
      await sleep(Math.min(interval, maxWait - elapsed), options.signal);
      if (options.pollInterval === undefined) interval = Math.min(Math.round(interval * 1.5), MAX_POLL_MS);
    }
  }

  /**
   * Deletes a finished conversion's stored input and result now, instead of waiting for the
   * scheduled cleanup. Answers `DELETED` or `ALREADY_GONE`; a job still running throws `ConflictError`.
   */
  async deleteFiles(fileId: string, options?: RequestOptions): Promise<DeleteFilesResponse> {
    const { data } = await this.#client.request<DeleteFilesResponse>(
      { method: "DELETE", path: `/v1/jobs/${encodeURIComponent(fileId)}/files`, auth: true, retry: "idempotent" },
      options,
    );
    return data;
  }
}

export class Formats {
  readonly #client: APIClient;
  constructor(client: APIClient) {
    this.#client = client;
  }

  /** Every conversion the API offers, with the options each takes. Needs no API key. */
  async list(options?: RequestOptions): Promise<FormatsResponse> {
    const { data } = await this.#client.request<FormatsResponse>(
      { method: "GET", path: "/v1/formats", auth: false, retry: "idempotent" },
      options,
    );
    return data;
  }
}

/** The API wallet that this key spends from. */
export class Credits {
  readonly #client: APIClient;
  constructor(client: APIClient) {
    this.#client = client;
  }

  /**
   * Reads the credits left in the API wallet for this key's account (`{ wallet, balance, topUpUrl }`).
   * Throws `NotFoundError` (404) when the API wallet is not enabled or this key has no API wallet.
   * Requires an API key; signed URLs cannot read the wallet.
   */
  async retrieve(options?: RequestOptions): Promise<CreditsResponse> {
    const { data } = await this.#client.request<CreditsResponse>(
      { method: "GET", path: "/v1/credits", auth: true, retry: "idempotent" },
      options,
    );
    return data;
  }
}

/** The tools that are not a conversion from one format to another: merge, split, OCR, compress and more. */
export class Operations {
  readonly #client: APIClient;
  readonly #jobs: Jobs;
  constructor(client: APIClient, jobs: Jobs) {
    this.#client = client;
    this.#jobs = jobs;
  }

  /** Every operation, with the files and options each one takes. Needs no API key. */
  async list(options?: RequestOptions): Promise<OperationInfo[]> {
    const { data } = await this.#client.request<OperationsResponse>(
      { method: "GET", path: "/v1/operations", auth: false, retry: "idempotent" },
      options,
    );
    return data.operations;
  }

  /**
   * Runs an operation and, by default, waits for the result, like `convert()`.
   *
   * ```ts
   * const merged = await novitora.operations.run({ name: "merge", files: ["a.pdf", "b.pdf"] });
   * await merged.saveTo("merged.pdf");
   * ```
   */
  run<N extends OperationName>(
    params: RunOperationParams<N> & { wait?: true | WaitOptions },
    options?: RequestOptions,
  ): Promise<Conversion>;
  run<N extends OperationName>(
    params: RunOperationParams<N>,
    options?: RequestOptions,
  ): Promise<Conversion | PendingJob>;
  async run<N extends OperationName>(
    params: RunOperationParams<N>,
    options: RequestOptions = {},
  ): Promise<Conversion | PendingJob> {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(params.name)) {
      throw new NovitoraError(`"${params.name}" is not an operation: operations.list() names them.`);
    }
    const form = new FormData();
    appendOptions(form, params.options);
    if (params.files) {
      if (params.files.length === 0) throw new NovitoraError("Pass at least one file in `files`.");
      for (const item of params.files) {
        const { file, filename } =
          typeof item === "object" && item !== null && "file" in item ? item : { file: item, filename: undefined };
        const upload = await prepareUpload(file, filename);
        form.append("files", upload.blob, upload.filename);
      }
    } else if (params.file !== undefined) {
      const upload = await prepareUpload(params.file, params.filename);
      form.append("file", upload.blob, upload.filename);
    } else {
      throw new NovitoraError("Pass `file`, or `files` for an operation that takes several.");
    }
    return startJob(
      this.#client,
      this.#jobs,
      { path: `/v1/operations/${params.name}`, form, auth: true, wait: params.wait },
      options,
    );
  }
}

/** The Novitora API client. */
export class Novitora {
  readonly credits: Credits;
  readonly jobs: Jobs;
  readonly formats: Formats;
  readonly operations: Operations;
  readonly webhooks: Webhooks;
  readonly #client: APIClient;

  constructor(options: ClientOptions = {}) {
    this.#client = new APIClient(options);
    this.credits = new Credits(this.#client);
    this.jobs = new Jobs(this.#client);
    this.formats = new Formats(this.#client);
    this.operations = new Operations(this.#client, this.jobs);
    this.webhooks = new Webhooks(this.#client);
  }

  get baseURL(): string {
    return this.#client.baseURL;
  }

  /**
   * Converts a file and, by default, waits for the result.
   *
   * ```ts
   * const result = await novitora.convert({ file: "report.docx", to: "pdf" });
   * await result.saveTo("report.pdf");
   * ```
   */
  convert(params: ConvertParams & { wait?: true | WaitOptions }, options?: RequestOptions): Promise<Conversion>;
  convert(params: ConvertParams, options?: RequestOptions): Promise<Conversion | PendingJob>;
  async convert(params: ConvertParams, options: RequestOptions = {}): Promise<Conversion | PendingJob> {
    // The file goes last: the API reads the form's other fields before the file part.
    const form = new FormData();
    appendOptions(form, params.options);
    if (params.webhookUrl !== undefined) form.append("webhookUrl", params.webhookUrl);
    if (params.webhookSecret !== undefined) form.append("webhookSecret", params.webhookSecret);
    let name: string;
    if (params.fileUrl !== undefined && (params.file !== undefined || params.filename !== undefined)) {
      // The types already refuse this; plain JavaScript callers get the same answer at run time.
      throw new NovitoraError("Pass `file` or `fileUrl`, not both; with `fileUrl` pass `from` for the format.");
    }
    if (params.fileUrl !== undefined) {
      const url = urlOf(params.fileUrl);
      name = url.pathname;
      form.append("fileUrl", url.href);
    } else if (params.file !== undefined) {
      const upload = await prepareUpload(params.file, params.filename);
      name = upload.filename;
      form.append("file", upload.blob, upload.filename);
    } else {
      throw new NovitoraError("Pass `file`, or `fileUrl` for the API to fetch the file from its address.");
    }

    let path: string;
    if (params.signedUrl) {
      path = params.signedUrl;
    } else {
      if (!params.to) throw new NovitoraError('Pass `to`, the format to convert to, such as "pdf".');
      const extension = extensionOf(name);
      // Text after an address's last dot can be part of a token, so one that is no format counts as no extension
      // and is never quoted back in the message below.
      const guessed =
        params.fileUrl !== undefined && extension !== undefined && !FORMAT.test(extension) ? undefined : extension;
      const fromFormat = params.from ?? guessed;
      if (!fromFormat) {
        throw new NovitoraError(
          (params.fileUrl === undefined
            ? `Cannot tell the source format of "${name}": `
            : "Cannot tell the source format of the file at `fileUrl`: ") +
            "pass `from`, or a name or address that ends in an extension.",
        );
      }
      path = `/v1/convert/${encodeURIComponent(normalizeFormat(fromFormat, "from"))}/${encodeURIComponent(normalizeFormat(params.to, "to"))}`;
    }
    return startJob(this.#client, this.jobs, { path, form, auth: !params.signedUrl, wait: params.wait }, options);
  }

  /**
   * Mints a pre-signed conversion URL that works without an API key until it expires: hand it to a
   * script, an agent or a third party instead of the key. Calls made with it count against this key's
   * limits.
   */
  async sign(params: { from: string; to: string; expiresIn?: number }, options?: RequestOptions): Promise<SignedUrl> {
    const { data } = await this.#client.request<SignedUrl>(
      {
        method: "GET",
        path: "/v1/sign",
        query: {
          source: normalizeFormat(params.from, "from"),
          target: normalizeFormat(params.to, "to"),
          expiresIn: params.expiresIn,
        },
        auth: true,
        retry: "idempotent",
      },
      options,
    );
    return data;
  }
}
