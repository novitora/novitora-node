// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import Novitora, {
  APIConnectionError,
  APIConnectionTimeoutError,
  APIUserAbortError,
  AuthenticationError,
  BadRequestError,
  Conversion,
  ConversionFailedError,
  type ConversionOptions,
  type ConvertParams,
  FileImportError,
  InternalServerError,
  JobTimeoutError,
  NotFoundError,
  NovitoraError,
  PaymentRequiredError,
  PermissionDeniedError,
  RateLimitError,
  UnprocessableEntityError,
  VERSION,
  verifyWebhook,
  WebhookVerificationError,
} from "../src/index.js";

interface Call {
  method: string;
  url: URL;
  headers: Headers;
  form?: FormData;
  text?: string;
}

type Reply = Response | Error | ((call: Call) => Response | Promise<Response>);

/** A fetch that answers from a queue and records every call. */
const fakeFetch = (replies: Reply[]) => {
  const calls: Call[] = [];
  const fn = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    const call: Call = {
      method: init.method ?? "GET",
      url,
      headers: new Headers(init.headers),
      form: init.body instanceof FormData ? init.body : undefined,
      text: typeof init.body === "string" ? init.body : undefined,
    };
    calls.push(call);
    const reply = replies.shift();
    if (!reply) throw new Error(`unexpected request ${call.method} ${url}`);
    if (reply instanceof Error) throw reply;
    return typeof reply === "function" ? reply(call) : reply;
  };
  return { fetch: fn as typeof fetch, calls };
};

const fileOf = (call: Call | undefined): File => {
  const file = call?.form?.get("file");
  if (!(file instanceof File)) throw new Error("no file in the request");
  return file;
};

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

const completed = {
  statusCode: 200,
  status: "completed",
  fileId: "f1",
  fileName: "sample.webp",
  downloadLink: "https://files.example/sample.webp?sig=1",
};

const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);

const client = (replies: Reply[], extra: ConstructorParameters<typeof Novitora>[0] = {}) => {
  const fake = fakeFetch(replies);
  return { novitora: new Novitora({ apiKey: "ak_test", fetch: fake.fetch, ...extra }), calls: fake.calls };
};

describe("convert", () => {
  it("types and sends the GIF frame rate and the video track switches without a cast", async () => {
    const { novitora, calls } = client([json(200, completed), json(200, completed)]);
    const gif: ConversionOptions = { frameRate: 15 };
    const video: ConversionOptions = { keepAllAudio: true, keepSubtitles: "false" };
    await novitora.convert({ file: png, filename: "clip.mp4", to: "gif", options: gif });
    await novitora.convert({ file: png, filename: "film.mkv", to: "mp4", options: video });
    expect(calls[0]?.url.toString()).toBe("https://api.novitora.com/v1/convert/mp4/gif");
    expect(calls[0]?.form?.get("frameRate")).toBe("15");
    expect(calls[1]?.url.toString()).toBe("https://api.novitora.com/v1/convert/mkv/mp4");
    expect(calls[1]?.form?.get("keepAllAudio")).toBe("true");
    expect(calls[1]?.form?.get("keepSubtitles")).toBe("false");
  });

  it("sends the file, the options and the key, and returns the result", async () => {
    const { novitora, calls } = client([json(200, completed, { "cf-ray": "ray-1" })]);
    const result = await novitora.convert({
      file: png,
      filename: "sample.png",
      to: "WEBP",
      options: { compressionLevel: 80, stripMetadata: false },
    });

    expect(result).toBeInstanceOf(Conversion);
    expect(result.toJSON()).toEqual({
      status: "completed",
      fileId: "f1",
      fileName: "sample.webp",
      downloadLink: completed.downloadLink,
    });
    expect(result.requestId).toBe("ray-1");
    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call?.method).toBe("POST");
    expect(call?.url.toString()).toBe("https://api.novitora.com/v1/convert/png/webp");
    expect(call?.headers.get("x-api-key")).toBe("ak_test");
    expect(call?.headers.get("user-agent")).toBe(`novitora-node/${VERSION}`);
    expect(call?.form?.get("compressionLevel")).toBe("80");
    expect(call?.form?.get("stripMetadata")).toBe("false");
    const file = fileOf(call);
    expect(file.name).toBe("sample.png");
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(png);
  });

  it("reads a file from disk and takes the source format from its name", async () => {
    const dir = await mkdtemp(join(tmpdir(), "novitora-"));
    try {
      const path = join(dir, "Report.DOCX");
      await writeFile(path, "docx bytes");
      const { novitora, calls } = client([json(200, { ...completed, fileName: "Report.pdf" })]);
      await novitora.convert({ file: path, to: "pdf" });
      expect(calls[0]?.url.pathname).toBe("/v1/convert/docx/pdf");
      expect(fileOf(calls[0]).name).toBe("Report.DOCX");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("refuses a file whose format it cannot tell", async () => {
    const { novitora, calls } = client([]);
    await expect(novitora.convert({ file: png, to: "webp" })).rejects.toThrow(/Cannot tell the source format/);
    expect(calls).toHaveLength(0);
  });

  it("polls a job past the API's wait window and keeps the notice", async () => {
    const notice = { code: "DAMAGED_PRESENTATION", message: "Slide 2 is damaged", slides: [2] };
    const { novitora, calls } = client([
      json(202, { statusCode: 202, status: "processing", fileId: "f2", statusUrl: "/v1/jobs/f2", notice }),
      json(200, { statusCode: 200, status: "processing", fileId: "f2" }),
      json(200, { ...completed, fileId: "f2", fileName: "deck.pdf" }),
    ]);
    const result = await novitora.convert({
      file: png,
      filename: "deck.pptx",
      to: "pdf",
      wait: { pollInterval: 1 },
    });
    expect(result.fileName).toBe("deck.pdf");
    expect(result.notice).toEqual(notice);
    expect(calls.map((c) => `${c.method} ${c.url.pathname}`)).toEqual([
      "POST /v1/convert/pptx/pdf",
      "GET /v1/jobs/f2",
      "GET /v1/jobs/f2",
    ]);
    expect(calls[1]?.headers.get("x-api-key")).toBe("ak_test");
  });

  it("returns the pending job when told not to wait", async () => {
    const { novitora } = client([
      json(202, { statusCode: 202, status: "processing", fileId: "f3", statusUrl: "/v1/jobs/f3" }),
    ]);
    const pending = await novitora.convert({ file: png, filename: "a.png", to: "webp", wait: false });
    expect(pending).toMatchObject({ status: "processing", fileId: "f3", statusUrl: "/v1/jobs/f3" });
  });

  it("reads a 422 failed answer as a failed conversion, and anything else at 422 or 502 as an API error", async () => {
    const failed422 = client([
      json(422, { statusCode: 422, status: "failed", fileId: "f6", reason: "PDF_ENCRYPTED", message: "Protected" }),
    ]);
    const error = await failed422.novitora.convert({ file: png, filename: "a.pdf", to: "docx" }).catch((e) => e);
    expect(error).toBeInstanceOf(ConversionFailedError);
    expect(error).toMatchObject({ fileId: "f6", reason: "PDF_ENCRYPTED" });

    const edge502 = client([
      new Response("error code: 502", { status: 502, headers: { "content-type": "text/plain" } }),
    ]);
    const unreachable = await edge502.novitora.convert({ file: png, filename: "a.png", to: "webp" }).catch((e) => e);
    expect(unreachable).toBeInstanceOf(InternalServerError);
    expect(unreachable).not.toBeInstanceOf(ConversionFailedError);
    expect(unreachable.status).toBe(502);

    const invalid422 = client([json(422, { statusCode: 422, message: "quality must be a number" })]);
    const invalid = await invalid422.novitora.convert({ file: png, filename: "a.png", to: "webp" }).catch((e) => e);
    expect(invalid).toBeInstanceOf(UnprocessableEntityError);
  });

  it("throws ConversionFailedError for a failed conversion, with the API's reason", async () => {
    const sync = client([json(502, { statusCode: 502, status: "failed", fileId: "f4", message: "Conversion failed" })]);
    const error = await sync.novitora.convert({ file: png, filename: "a.png", to: "webp" }).catch((e) => e);
    expect(error).toBeInstanceOf(ConversionFailedError);
    expect(error.fileId).toBe("f4");
    expect(sync.calls).toHaveLength(1);

    const polled = client([
      json(202, { statusCode: 202, status: "processing", fileId: "f5", statusUrl: "/v1/jobs/f5" }),
      json(200, {
        statusCode: 200,
        status: "failed",
        fileId: "f5",
        reason: "PDF_ENCRYPTED",
        message: "The PDF is protected",
      }),
    ]);
    const failed = await polled.novitora
      .convert({ file: png, filename: "a.pdf", to: "docx", wait: { pollInterval: 1 } })
      .catch((e) => e);
    expect(failed).toBeInstanceOf(ConversionFailedError);
    expect(failed.reason).toBe("PDF_ENCRYPTED");
    expect(failed.message).toBe("Conversion failed: The PDF is protected");
  });

  it("stops waiting at maxWait and says how to keep waiting", async () => {
    // The job never finishes, so every poll answers `processing`. A finite queue would run dry whenever a
    // timer fires early or late, and the SDK would report a connection error instead of the timeout.
    let polls = 0;
    const stillProcessing = async (_input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
      if (init.method === "POST") {
        return json(202, { statusCode: 202, status: "processing", fileId: "f6", statusUrl: "/v1/jobs/f6" });
      }
      polls += 1;
      return json(200, { statusCode: 200, status: "processing", fileId: "f6" });
    };
    const novitora = new Novitora({ apiKey: "ak_test", fetch: stillProcessing as typeof fetch });
    const error = await novitora
      .convert({ file: png, filename: "a.png", to: "webp", wait: { maxWait: 5, pollInterval: 5 } })
      .catch((e) => e);
    expect(error).toBeInstanceOf(JobTimeoutError);
    expect(error.fileId).toBe("f6");
    expect(error.message).toContain('Call jobs.wait("f6") to keep waiting.');
    expect(polls).toBeGreaterThanOrEqual(1);
  });

  it("uses a signed URL without sending a key, and polls the signed status URL", async () => {
    const signed = "https://api.novitora.com/v1/convert/png/webp?keyId=k&expires=9&sig=abc";
    const { novitora, calls } = client(
      [
        json(202, {
          statusCode: 202,
          status: "processing",
          fileId: "f7",
          statusUrl: "/v1/jobs/f7?keyId=k&expires=9&sig=def",
        }),
        json(200, completed),
      ],
      { apiKey: null },
    );
    await novitora.convert({ file: png, filename: "a.png", signedUrl: signed, wait: { pollInterval: 1 } });
    expect(calls[0]?.url.toString()).toBe(signed);
    expect(calls[0]?.headers.has("x-api-key")).toBe(false);
    expect(calls[1]?.url.toString()).toBe("https://api.novitora.com/v1/jobs/f7?keyId=k&expires=9&sig=def");
    expect(calls[1]?.headers.has("x-api-key")).toBe(false);
  });

  it("asks for a key when it has none", async () => {
    const { novitora } = client([], { apiKey: null });
    await expect(novitora.convert({ file: png, filename: "a.png", to: "webp" })).rejects.toThrow(/No API key/);
  });
});

describe("retries", () => {
  it("retries a refused conversion after Retry-After", async () => {
    const { novitora, calls } = client([
      json(429, { statusCode: 429, error: "Too Many Requests", message: "Rate limit" }, { "retry-after": "0" }),
      json(200, completed),
    ]);
    await novitora.convert({ file: png, filename: "a.png", to: "webp" });
    expect(calls).toHaveLength(2);
    expect(fileOf(calls[1]).size).toBe(png.length);
  });

  it("never sends a conversion twice after a 500 or a dropped connection", async () => {
    const server = client([json(500, { statusCode: 500, message: "boom" })]);
    await expect(server.novitora.convert({ file: png, filename: "a.png", to: "webp" })).rejects.toBeInstanceOf(
      InternalServerError,
    );
    expect(server.calls).toHaveLength(1);

    const network = client([new TypeError("fetch failed")]);
    await expect(network.novitora.convert({ file: png, filename: "a.png", to: "webp" })).rejects.toBeInstanceOf(
      APIConnectionError,
    );
    expect(network.calls).toHaveLength(1);
  });

  it("retries reads after server errors and network failures", async () => {
    const { novitora, calls } = client([
      json(503, { statusCode: 503, message: "busy" }, { "retry-after": "0" }),
      new TypeError("fetch failed"),
      json(200, { conversions: [{ source: "png", target: "webp", options: [] }] }),
    ]);
    const formats = await novitora.formats.list();
    expect(formats.conversions).toHaveLength(1);
    expect(calls).toHaveLength(3);
    expect(calls[0]?.headers.has("x-api-key")).toBe(false);
  });

  it("does not wait out a long Retry-After, and exposes it", async () => {
    const { novitora, calls } = client([
      json(429, { statusCode: 429, message: "Monthly quota used up" }, { "retry-after": "86400" }),
    ]);
    const error = await novitora.formats.list().catch((e) => e);
    expect(error).toBeInstanceOf(RateLimitError);
    expect(error.retryAfter).toBe(86400);
    expect(calls).toHaveLength(1);
  });

  it("gives up after maxRetries", async () => {
    const { novitora, calls } = client([json(500, {}, { "retry-after": "0" }), json(500, {}, { "retry-after": "0" })], {
      maxRetries: 1,
    });
    await expect(novitora.formats.list()).rejects.toBeInstanceOf(InternalServerError);
    expect(calls).toHaveLength(2);
  });
});

describe("errors", () => {
  it("maps statuses to error classes and keeps the code and request id", async () => {
    const { novitora } = client([
      json(401, { statusCode: 401, error: "Unauthorized", message: "Invalid API key" }, { "cf-ray": "ray-9" }),
    ]);
    const error = await novitora.convert({ file: png, filename: "a.png", to: "webp" }).catch((e) => e);
    expect(error).toBeInstanceOf(AuthenticationError);
    expect(error).toBeInstanceOf(NovitoraError);
    expect(error.status).toBe(401);
    expect(error.message).toBe("401 Invalid API key");
    expect(error.requestId).toBe("ray-9");

    const payment = client([
      json(402, {
        statusCode: 402,
        error: "Payment Required",
        reason: "PAYMENT_REQUIRED",
        message: "Payment required",
      }),
    ]);
    const refused = await payment.novitora.convert({ file: png, filename: "a.png", to: "webp" }).catch((e) => e);
    expect(refused).toBeInstanceOf(PaymentRequiredError);
    expect(refused.reason).toBe("PAYMENT_REQUIRED");

    const invalid = client([]);
    await expect(
      invalid.novitora.convert({
        file: png,
        filename: "a.png",
        to: "webp",
        options: { webhookUrl: "https://other.example/h" } as unknown as Record<string, string>,
      }),
    ).rejects.toThrow(NovitoraError);
    await expect(invalid.novitora.convert({ file: new URL("https://example.com/a.png"), to: "webp" })).rejects.toThrow(
      NovitoraError,
    );
    expect(invalid.calls).toHaveLength(0);
  });

  it("exposes refusal codes, limit details and Retry-After across 402, 403, 429 and 503", async () => {
    const emptyWallet = client([
      json(402, {
        statusCode: 402,
        status: "FAILED",
        error: "Payment Required",
        reason: "WALLET_EMPTY",
        message: "Your API wallet is empty: a job needs at least 1 credit and 0 are left.",
        limit: { wallet: "api", needed: 1, balance: 0, topUpUrl: "https://novitora.com/account/billing" },
      }),
    ]);
    const err402 = await emptyWallet.novitora.convert({ file: png, filename: "a.png", to: "webp" }).catch((e) => e);
    expect(err402).toBeInstanceOf(PaymentRequiredError);
    expect(err402.status).toBe(402);
    expect(err402.reason).toBe("WALLET_EMPTY");
    expect(err402.limit).toEqual({
      wallet: "api",
      needed: 1,
      balance: 0,
      topUpUrl: "https://novitora.com/account/billing",
    });
    expect(emptyWallet.calls).toHaveLength(1);

    const noWallet = client([
      json(403, {
        statusCode: 403,
        status: "FAILED",
        error: "Forbidden",
        reason: "KEY_HAS_NO_WALLET",
        message: "This API key spends no API wallet.",
        limit: { wallet: "api", topUpUrl: "https://novitora.com/account/api-keys" },
      }),
    ]);
    const err403 = await noWallet.novitora.convert({ file: png, filename: "a.png", to: "webp" }).catch((e) => e);
    expect(err403).toBeInstanceOf(PermissionDeniedError);
    expect(err403.status).toBe(403);
    expect(err403.reason).toBe("KEY_HAS_NO_WALLET");
    expect(err403.limit).toEqual({ wallet: "api", topUpUrl: "https://novitora.com/account/api-keys" });
    expect(noWallet.calls).toHaveLength(1);

    const monthly = client([
      json(
        429,
        {
          statusCode: 429,
          error: "TooManyRequestsError",
          reason: "MONTHLY_LIMIT_REACHED",
          message: "This account has used its 1000 API calls for the month",
        },
        { "retry-after": "86400" },
      ),
    ]);
    const errMonthly = await monthly.novitora.convert({ file: png, filename: "a.png", to: "webp" }).catch((e) => e);
    expect(errMonthly).toBeInstanceOf(RateLimitError);
    expect(errMonthly.status).toBe(429);
    expect(errMonthly.reason).toBe("MONTHLY_LIMIT_REACHED");
    expect(errMonthly.retryAfter).toBe(86400);
    expect(errMonthly.limit).toBeUndefined();
    expect(monthly.calls).toHaveLength(1);

    const perMinute = client(
      [
        json(
          429,
          { statusCode: 429, error: "Too Many Requests", message: "Too many calls this minute" },
          { "retry-after": "12" },
        ),
      ],
      { maxRetries: 0 },
    );
    const errMinute = await perMinute.novitora.convert({ file: png, filename: "a.png", to: "webp" }).catch((e) => e);
    expect(errMinute).toBeInstanceOf(RateLimitError);
    expect(errMinute.reason).toBeUndefined();
    expect(errMinute.retryAfter).toBe(12);

    const creditsDown = client(
      [
        json(
          503,
          {
            statusCode: 503,
            status: "FAILED",
            error: "Service Unavailable",
            reason: "CREDITS_UNAVAILABLE",
            message: "Your credits could not be checked just now. Try again in a minute.",
          },
          { "retry-after": "60" },
        ),
      ],
      { maxRetries: 0 },
    );
    const errCreditsDown = await creditsDown.novitora
      .convert({ file: png, filename: "a.png", to: "webp" })
      .catch((e) => e);
    expect(errCreditsDown).toBeInstanceOf(InternalServerError);
    expect(errCreditsDown.status).toBe(503);
    expect(errCreditsDown.reason).toBe("CREDITS_UNAVAILABLE");
    expect(errCreditsDown.retryAfter).toBe(60);
    expect(errCreditsDown.limit).toBeUndefined();

    const uploadChecksBusy = client(
      [
        json(
          503,
          {
            statusCode: 503,
            status: "FAILED",
            error: "Service Unavailable",
            reason: "UPLOAD_CHECKS_BUSY",
            message: "Every reader that checks uploaded files is in use.",
          },
          { "retry-after": "5" },
        ),
      ],
      { maxRetries: 0 },
    );
    const errUploadBusy = await uploadChecksBusy.novitora
      .convert({ file: png, filename: "a.png", to: "webp" })
      .catch((e) => e);
    expect(errUploadBusy).toBeInstanceOf(InternalServerError);
    expect(errUploadBusy.status).toBe(503);
    expect(errUploadBusy.reason).toBe("UPLOAD_CHECKS_BUSY");
    expect(errUploadBusy.retryAfter).toBe(5);

    const busy503 = client(
      [json(503, { statusCode: 503, error: "Service Unavailable", message: "Try again shortly" })],
      { maxRetries: 0 },
    );
    const errBusy = await busy503.novitora.convert({ file: png, filename: "a.png", to: "webp" }).catch((e) => e);
    expect(errBusy).toBeInstanceOf(InternalServerError);
    expect(errBusy.status).toBe(503);
    expect(errBusy.reason).toBeUndefined();
    expect(errBusy.retryAfter).toBeUndefined();

    const arrayLimit = client([json(402, { statusCode: 402, reason: "WALLET_EMPTY", limit: ["not", "an", "object"] })]);
    const errArrayLimit = await arrayLimit.novitora
      .convert({ file: png, filename: "a.png", to: "webp" })
      .catch((e) => e);
    expect(errArrayLimit).toBeInstanceOf(PaymentRequiredError);
    expect(errArrayLimit.limit).toBeUndefined();

    const withCode = client([json(400, { statusCode: 400, code: "CUSTOM_CODE", message: "Bad input" })]);
    const coded = await withCode.novitora.convert({ file: png, filename: "a.png", to: "webp" }).catch((e) => e);
    expect(coded).toBeInstanceOf(BadRequestError);
    expect(coded.code).toBe("CUSTOM_CODE");
  });

  it("retries 503 CREDITS_UNAVAILABLE after its 60 s Retry-After, then surfaces the error", async () => {
    vi.useFakeTimers();
    try {
      const reply = () =>
        json(
          503,
          {
            statusCode: 503,
            status: "FAILED",
            error: "Service Unavailable",
            reason: "CREDITS_UNAVAILABLE",
            message: "Your credits could not be checked just now. Try again in a minute.",
          },
          { "retry-after": "60" },
        );
      const { novitora, calls } = client([reply(), reply()], { maxRetries: 1 });
      const pending = novitora.convert({ file: png, filename: "a.png", to: "webp" }).catch((e) => e);
      await vi.advanceTimersByTimeAsync(59_999);
      expect(calls).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      const error = await pending;
      expect(error).toBeInstanceOf(InternalServerError);
      expect(error.status).toBe(503);
      expect(error.reason).toBe("CREDITS_UNAVAILABLE");
      expect(error.retryAfter).toBe(60);
      expect(calls).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("times out a request that takes too long", async () => {
    const novitora = new Novitora({
      apiKey: "ak_test",
      timeout: 10,
      maxRetries: 0,
      fetch: ((_input: string | URL, init?: RequestInit) =>
        new Promise((_, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
        })) as typeof fetch,
    });
    await expect(novitora.formats.list()).rejects.toBeInstanceOf(APIConnectionTimeoutError);
  });

  it("stops when the caller aborts", async () => {
    const controller = new AbortController();
    const novitora = new Novitora({
      apiKey: "ak_test",
      fetch: ((_input: string | URL, init?: RequestInit) =>
        new Promise((_, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
          controller.abort();
        })) as typeof fetch,
    });
    await expect(novitora.formats.list({ signal: controller.signal })).rejects.toBeInstanceOf(APIUserAbortError);
  });
});

describe("other calls", () => {
  it("signs a URL, reads and deletes a job", async () => {
    const { novitora, calls } = client([
      json(200, { url: "https://api.novitora.com/v1/convert/png/webp?sig=1", method: "POST", expires: 1 }),
      json(200, { statusCode: 200, status: "processing", fileId: "f8" }),
      json(200, { statusCode: 200, status: "DELETED" }),
    ]);
    const signed = await novitora.sign({ from: ".PNG", to: "webp", expiresIn: 600 });
    expect(signed.method).toBe("POST");
    const job = await novitora.jobs.retrieve("f8");
    expect(job.status).toBe("processing");
    const deleted = await novitora.jobs.deleteFiles("f8");
    expect(deleted.status).toBe("DELETED");
    expect(calls.map((c) => `${c.method} ${c.url.pathname}${c.url.search}`)).toEqual([
      "GET /v1/sign?source=png&target=webp&expiresIn=600",
      "GET /v1/jobs/f8",
      "DELETE /v1/jobs/f8/files",
    ]);
  });

  it("saves the result to disk without the API key", async () => {
    const dir = await mkdtemp(join(tmpdir(), "novitora-"));
    try {
      const { novitora, calls } = client([json(200, completed), new Response("webp bytes", { status: 200 })]);
      const result = await novitora.convert({ file: png, filename: "a.png", to: "webp" });
      const out = await result.saveTo(join(dir, "a.webp"));
      expect(await readFile(out, "utf8")).toBe("webp bytes");
      expect(calls[1]?.url.toString()).toBe(completed.downloadLink);
      expect(calls[1]?.headers.has("x-api-key")).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("reads the key and base URL from the environment", async () => {
    process.env.NOVITORA_API_KEY = "ak_env";
    process.env.NOVITORA_BASE_URL = "http://localhost:4000/";
    try {
      const fake = fakeFetch([json(200, { url: "u", method: "POST", expires: 1 })]);
      const novitora = new Novitora({ fetch: fake.fetch });
      await novitora.sign({ from: "png", to: "webp" });
      expect(fake.calls[0]?.url.origin).toBe("http://localhost:4000");
      expect(fake.calls[0]?.headers.get("x-api-key")).toBe("ak_env");
    } finally {
      delete process.env.NOVITORA_API_KEY;
      delete process.env.NOVITORA_BASE_URL;
    }
  });
});

/** Starts a loopback server and returns its origin and a close function. */
const listen = async (handler: Parameters<typeof createServer>[1]): Promise<{ origin: string; server: Server }> => {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server };
};

describe("error bodies", () => {
  it("gives the typed error for a JSON null body", async () => {
    const { novitora } = client([json(400, null)], { maxRetries: 0 });
    const error = await novitora.jobs.retrieve("f1").catch((e) => e);
    expect(error).toBeInstanceOf(BadRequestError);
    expect(error.message).toBe("400 status code (no body)");
  });
});

describe("where the key goes", () => {
  it("never follows a redirect, so the key cannot leave the API host", async () => {
    const keysElsewhere: string[] = [];
    const other = await listen((req, res) => {
      keysElsewhere.push(String(req.headers["x-api-key"] ?? ""));
      res.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
    const api = await listen((_req, res) => {
      res.writeHead(302, { location: `${other.origin}/elsewhere` }).end();
    });
    try {
      const novitora = new Novitora({ apiKey: "ak_test", baseURL: api.origin, maxRetries: 0 });
      await expect(novitora.jobs.retrieve("job1")).rejects.toMatchObject({ status: 302 });
      expect(keysElsewhere).toEqual([]);
    } finally {
      api.server.close();
      other.server.close();
    }
  });

  it("keeps the base URL's path", async () => {
    const { novitora, calls } = client([json(200, { url: "u", method: "POST", expires: 1 })], {
      baseURL: "https://gw.example.com/novitora/",
    });
    await novitora.sign({ from: "png", to: "webp" });
    expect(`${calls[0]?.url.origin}${calls[0]?.url.pathname}`).toBe("https://gw.example.com/novitora/v1/sign");
  });

  it("keeps a status URL that starts with // on the API host", async () => {
    const { novitora, calls } = client([json(200, completed)]);
    await novitora.jobs.retrieve("f1", { statusUrl: "//other.example/v1/jobs/f1" });
    expect(calls[0]?.url.origin).toBe("https://api.novitora.com");
    expect(calls[0]?.headers.get("x-api-key")).toBe("ak_test");
  });

  it.each(["https://other.example/v1/jobs/f1", "\\\\other.example/v1/jobs/f1", " //other.example/v1/jobs/f1"])(
    "refuses to send the key to another host: %j",
    async (statusUrl) => {
      const { novitora, calls } = client([json(200, completed)]);
      await expect(novitora.jobs.retrieve("f1", { statusUrl })).rejects.toThrow(NovitoraError);
      expect(calls).toEqual([]);
    },
  );
});

afterEach(() => {
  delete process.env.NOVITORA_API_KEY;
});

describe("convert from an address", () => {
  it("sends fileUrl instead of a file, and takes the source format from the address", async () => {
    const { novitora, calls } = client([json(200, completed)]);
    await novitora.convert({
      fileUrl: "https://files.example/reports/q3.docx?dl=1",
      to: "pdf",
      webhookUrl: "https://hooks.example/novitora",
      webhookSecret: "a-secret-of-16-chars",
    });
    const call = calls[0];
    expect(call?.url.pathname).toBe("/v1/convert/docx/pdf");
    expect(call?.form?.get("fileUrl")).toBe("https://files.example/reports/q3.docx?dl=1");
    expect(call?.form?.has("file")).toBe(false);
    expect(call?.form?.get("webhookUrl")).toBe("https://hooks.example/novitora");
    expect(call?.form?.get("webhookSecret")).toBe("a-secret-of-16-chars");
    expect(call?.headers.get("x-api-key")).toBe("ak_test");
  });

  it("asks for `from` when the address has no extension, before sending anything", async () => {
    const { novitora, calls } = client([]);
    await expect(novitora.convert({ fileUrl: "https://drive.google.com/file/d/abc/view", to: "pdf" })).rejects.toThrow(
      /pass `from`/,
    );
    await expect(novitora.convert({ fileUrl: "not an address", to: "pdf" })).rejects.toThrow(/not an address/);
    // An address can carry a token: the messages never repeat it, because they end up in logs.
    const withTokens = [
      "https://alice:hunter2@files.example/share/download?token=SECRET",
      "token=SECRET hunter2",
      "https://files.example/share/report.SECRET%21token",
      "https://files.example/dl/eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0._SflKxwRJSMeKKF2QT4fw",
      "https://files.example/dl/abc.ZGVmZw==",
    ];
    for (const fileUrl of withTokens) {
      const error = await novitora.convert({ fileUrl, to: "pdf" }).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(NovitoraError);
      expect((error as Error).message).not.toMatch(/SECRET|hunter2|SflKx|ZGVmZw/i);
    }
    const both = { file: png, fileUrl: "https://files.example/a.png", to: "webp" } as unknown as ConvertParams;
    await expect(novitora.convert(both)).rejects.toThrow(/not both/);
    expect(calls).toHaveLength(0);
  });

  it("throws FileImportError with the reason when the API cannot fetch the file, and never retries it", async () => {
    const unreachable = client([
      json(400, {
        statusCode: 400,
        error: "Bad Request",
        reason: "URL_UNREACHABLE",
        message: "We could not reach it.",
      }),
    ]);
    const error = await unreachable.novitora
      .convert({ fileUrl: "https://files.example/a.png", to: "webp" })
      .catch((e) => e);
    expect(error).toBeInstanceOf(FileImportError);
    expect(error).toBeInstanceOf(NovitoraError);
    expect(error.status).toBe(400);
    expect(error.reason).toBe("URL_UNREACHABLE");
    expect(unreachable.calls).toHaveLength(1);

    const tooLarge = client([json(413, { statusCode: 413, reason: "URL_TOO_LARGE", message: "Too large." })]);
    const large = await tooLarge.novitora
      .convert({ fileUrl: "https://files.example/a.png", to: "webp" })
      .catch((e) => e);
    expect(large).toBeInstanceOf(FileImportError);
    expect(large.reason).toBe("URL_TOO_LARGE");

    const other = client([json(400, { statusCode: 400, reason: "WEBHOOK_URL_REFUSED", message: "Not allowed." })]);
    const refused = await other.novitora
      .convert({ file: png, filename: "a.png", to: "webp", webhookUrl: "http://10.0.0.1/" })
      .catch((e) => e);
    expect(refused).toBeInstanceOf(BadRequestError);
    expect(refused.reason).toBe("WEBHOOK_URL_REFUSED");
  });
});

describe("too many jobs in flight", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("waits the Retry-After seconds, then starts the job", async () => {
    vi.useFakeTimers();
    const inFlight = {
      statusCode: 429,
      error: "Too Many Requests",
      reason: "TOO_MANY_JOBS_IN_FLIGHT",
      message: "This account already has 2 heavy jobs queued or running, its limit.",
      limit: { load: "heavy", jobsInFlight: 2, maxJobsInFlight: 2 },
    };
    const { novitora, calls } = client([json(429, inFlight, { "retry-after": "5" }), json(200, completed)]);
    const result = novitora.convert({ file: png, filename: "a.png", to: "webp" });
    await vi.advanceTimersByTimeAsync(4999);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toBeInstanceOf(Conversion);
    expect(calls).toHaveLength(2);
  });

  it("says which cap was reached once the retries run out", async () => {
    const inFlight = (n: number) =>
      json(
        429,
        {
          statusCode: 429,
          reason: "TOO_MANY_JOBS_IN_FLIGHT",
          message: "Busy",
          limit: { load: "all", jobsInFlight: n, maxJobsInFlight: 6 },
        },
        { "retry-after": "0" },
      );
    const { novitora, calls } = client([inFlight(6), inFlight(6), inFlight(6)]);
    const error = await novitora.convert({ file: png, filename: "a.png", to: "webp" }).catch((e) => e);
    expect(error).toBeInstanceOf(RateLimitError);
    expect(error.reason).toBe("TOO_MANY_JOBS_IN_FLIGHT");
    expect(error.retryAfter).toBe(0);
    expect(error.limit).toEqual({ load: "all", jobsInFlight: 6, maxJobsInFlight: 6 });
    expect(calls).toHaveLength(3);
  });
});

describe("operations", () => {
  it("lists the operations without a key", async () => {
    const operation = {
      name: "merge",
      summary: "Merge PDFs",
      accepts: ["pdf"],
      multipleFiles: true,
      options: ["order"],
      load: "standard",
    };
    const { novitora, calls } = client([json(200, { operations: [operation] })]);
    expect(await novitora.operations.list()).toEqual([operation]);
    expect(calls[0]?.url.pathname).toBe("/v1/operations");
    expect(calls[0]?.headers.has("x-api-key")).toBe(false);
  });

  it("merges several files in order, with the key, and waits for the result", async () => {
    const { novitora, calls } = client([
      json(202, { statusCode: 202, status: "processing", fileId: "m1", statusUrl: "/v1/jobs/m1" }),
      json(200, { ...completed, fileId: "m1", fileName: "merged.pdf" }),
    ]);
    const merged = await novitora.operations.run({
      name: "merge",
      files: [{ file: png, filename: "b.pdf" }, new File([png], "a.pdf")],
      options: { order: "2,1" },
      wait: { pollInterval: 1 },
    });
    expect(merged.fileName).toBe("merged.pdf");
    const call = calls[0];
    expect(call?.url.pathname).toBe("/v1/operations/merge");
    expect(call?.headers.get("x-api-key")).toBe("ak_test");
    expect(call?.form?.getAll("files").map((file) => (file as File).name)).toEqual(["b.pdf", "a.pdf"]);
    expect(call?.form?.get("order")).toBe("2,1");
    expect(calls[1]?.url.pathname).toBe("/v1/jobs/m1");
  });

  it("hands back what remove-metadata took out, at once or after a wait", async () => {
    const field = { name: "GPSPosition", label: "GPS Position", value: "51.5 N, 0.1 W" };
    const data = { removed: [{ kind: "location", count: 1, fields: [field] }], left: [], truncated: false };
    const accepted = { statusCode: 202, status: "processing", fileId: "f1", statusUrl: "/v1/jobs/f1" };
    for (const replies of [
      [json(200, { ...completed, data })],
      [json(202, accepted), json(200, { ...completed, data })],
    ]) {
      const { novitora } = client(replies);
      const clean = await novitora.operations.run({ name: "remove-metadata", file: png, wait: { pollInterval: 1 } });
      expect(clean.data).toEqual(data);
      expect(clean.toJSON()).toMatchObject({ data });
    }
  });

  it("sends one file as `file`, and reads a failed operation as a failed conversion", async () => {
    const { novitora, calls } = client([
      json(422, { statusCode: 422, status: "failed", fileId: "o1", reason: "PDF_ENCRYPTED", message: "Locked." }),
    ]);
    const error = await novitora.operations
      .run({ name: "ocr", file: png, filename: "scan.png", options: { language: "deu" } })
      .catch((e) => e);
    expect(error).toBeInstanceOf(ConversionFailedError);
    expect(error.reason).toBe("PDF_ENCRYPTED");
    expect(fileOf(calls[0]).name).toBe("scan.png");
    expect(calls[0]?.form?.get("language")).toBe("deu");
    expect(calls).toHaveLength(1);
  });

  it("refuses a malformed name or no files before sending anything", async () => {
    const { novitora, calls } = client([]);
    await expect(novitora.operations.run({ name: "../jobs" as "merge", files: [png] })).rejects.toThrow(
      /not an operation/,
    );
    await expect(novitora.operations.run({ name: "merge", files: [] })).rejects.toThrow(/at least one file/);
    expect(calls).toHaveLength(0);
  });
});

describe("webhook endpoints", () => {
  it("creates an endpoint with a JSON body and never sends it twice", async () => {
    const created = {
      id: "we_0123456789abcdef",
      url: "https://hooks.example/novitora",
      events: ["job.completed", "job.failed"],
      status: "active",
      createdAt: "2026-12-06T10:00:00.000Z",
      secret: "whsec_example",
    };
    const ok = client([json(201, created)]);
    expect(await ok.novitora.webhooks.create({ url: "https://hooks.example/novitora", description: "Builds" })).toEqual(
      created,
    );
    const call = ok.calls[0];
    expect(call?.method).toBe("POST");
    expect(call?.url.pathname).toBe("/v1/webhooks");
    expect(call?.headers.get("content-type")).toBe("application/json");
    expect(JSON.parse(call?.text ?? "")).toEqual({ url: "https://hooks.example/novitora", description: "Builds" });

    const failing = client([json(500, { statusCode: 500, message: "boom" })]);
    await expect(failing.novitora.webhooks.create({ url: "https://hooks.example/x" })).rejects.toBeInstanceOf(
      InternalServerError,
    );
    expect(failing.calls).toHaveLength(1);
  });

  it("lists endpoints and deliveries, and deletes one", async () => {
    const endpoint = {
      id: "we_0123456789abcdef",
      url: "https://hooks.example/novitora",
      events: ["job.completed"],
      status: "active",
      createdAt: "2026-12-06T10:00:00.000Z",
    };
    const delivery = { endpointId: endpoint.id, eventId: "evt_f1", attempt: 1, statusCode: 200, outcome: "delivered" };
    const { novitora, calls } = client([
      json(200, { data: [endpoint] }),
      json(200, { data: [delivery] }),
      new Response(null, { status: 204 }),
    ]);
    expect(await novitora.webhooks.list()).toEqual([endpoint]);
    expect(await novitora.webhooks.deliveries({ limit: 20 })).toEqual([delivery]);
    await novitora.webhooks.delete("we_0123456789abcdef");
    expect(calls.map((call) => `${call.method} ${call.url.pathname}${call.url.search}`)).toEqual([
      "GET /v1/webhooks",
      "GET /v1/webhooks/deliveries?limit=20",
      "DELETE /v1/webhooks/we_0123456789abcdef",
    ]);
    expect(calls.every((call) => call.headers.get("x-api-key") === "ak_test")).toBe(true);
  });

  it("resends a dead-letter delivery without retrying non-refusals", async () => {
    const queued = { status: "queued", deliveryId: "d1", eventId: "evt_f1", fileId: "f1", attempt: 2 };
    const ok = client([json(202, queued)]);
    expect(await ok.novitora.webhooks.resendDelivery("d/1")).toEqual(queued);
    expect(ok.calls[0]?.method).toBe("POST");
    expect(ok.calls[0]?.url.pathname).toBe("/v1/webhooks/deliveries/d%2F1/resend");
    expect(ok.calls[0]?.headers.get("x-api-key")).toBe("ak_test");

    const failing = client([json(500, { statusCode: 500, message: "boom" })]);
    await expect(failing.novitora.webhooks.resendDelivery("d1")).rejects.toBeInstanceOf(InternalServerError);
    expect(failing.calls).toHaveLength(1);
  });
});

describe("credits", () => {
  it("reads the API wallet with the API key and forwards request options", async () => {
    const wallet = { wallet: "api" as const, balance: 42, topUpUrl: "https://novitora.com/account/api-keys" };
    const { novitora, calls } = client([json(200, wallet)]);
    const result = await novitora.credits.retrieve({ headers: { "x-trace": "1" } });
    expect(result).toEqual(wallet);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe("GET");
    expect(calls[0]?.url.toString()).toBe("https://api.novitora.com/v1/credits");
    expect(calls[0]?.headers.get("x-api-key")).toBe("ak_test");
    expect(calls[0]?.headers.get("x-trace")).toBe("1");
  });

  it("throws NotFoundError on 404 without retrying when the key has no API wallet", async () => {
    const { novitora, calls } = client([
      json(
        404,
        { statusCode: 404, status: "FAILED", error: "Not Found", message: "This key has no API wallet" },
        { "cf-ray": "ray-wallet" },
      ),
    ]);
    const error = await novitora.credits.retrieve().catch((caught) => caught);
    expect(error).toBeInstanceOf(NotFoundError);
    expect(error.status).toBe(404);
    expect(error.message).toBe("404 This key has no API wallet");
    expect(error.requestId).toBe("ray-wallet");
    expect(calls).toHaveLength(1);
  });

  it("requires an API key before sending anything", async () => {
    const { novitora, calls } = client([], { apiKey: null });
    await expect(novitora.credits.retrieve()).rejects.toThrow(/No API key/);
    expect(calls).toHaveLength(0);
  });

  it("retries transient server and network failures idempotently", async () => {
    const wallet = { wallet: "api" as const, balance: 7, topUpUrl: "https://novitora.com/account/api-keys" };
    const { novitora, calls } = client([
      json(503, { statusCode: 503, message: "Your credits could not be read just now." }, { "retry-after": "0" }),
      new TypeError("fetch failed"),
      json(200, wallet),
    ]);
    expect(await novitora.credits.retrieve()).toEqual(wallet);
    expect(calls).toHaveLength(3);
    expect(calls.every((call) => call.headers.get("x-api-key") === "ak_test")).toBe(true);
  });
});

describe("verifyWebhook", () => {
  // Signed by the API's webhook signer and checked with openssl.
  const secret = "whsec_test_0123456789abcdefABCDEF";
  const t = 1765000000;
  const body =
    '{"id":"evt_f_ab12","type":"job.completed","createdAt":"2025-12-06T05:46:40.000Z","data":{"fileId":"f_ab12","status":"completed","fileName":"report.pdf","downloadLink":"https://files.example/f_ab12","downloadExpiresAt":"2025-12-06T06:46:40.000Z"}}';
  const v1 = "de3572aec22108d44b91632062c12ae066ad36105ebd40c487d8759e5b7de7c4";
  const header = `t=${t},v1=${v1}`;

  it("returns the event for a signature the API made, from a string or bytes", async () => {
    const event = await verifyWebhook(body, header, secret, { now: t + 10 });
    expect(event.type).toBe("job.completed");
    expect(event.id).toBe("evt_f_ab12");
    const fromBytes = await verifyWebhook(new TextEncoder().encode(body), header, secret, { now: t });
    expect(fromBytes.data.fileId).toBe("f_ab12");
  });

  it("accepts the header when any of several signatures matches", async () => {
    const rotated = `t=${t}, v1=${"0".repeat(64)}, v1=${v1.toUpperCase()}`;
    await expect(verifyWebhook(body, rotated, secret, { now: t })).resolves.toMatchObject({ id: "evt_f_ab12" });
  });

  it("refuses a changed body, a wrong secret, and a timestamp outside the tolerance", async () => {
    await expect(verifyWebhook(body.replace("report.pdf", "other.pdf"), header, secret, { now: t })).rejects.toThrow(
      WebhookVerificationError,
    );
    await expect(verifyWebhook(body, header, `${secret}x`, { now: t })).rejects.toThrow(/No signature matches/);
    await expect(verifyWebhook(body, header, secret, { now: t + 301 })).rejects.toThrow(/301 s from now/);
    await expect(verifyWebhook(body, header, secret, { now: t - 301 })).rejects.toThrow(WebhookVerificationError);
    await expect(verifyWebhook(body, header, secret, { now: t + 301, tolerance: 600 })).resolves.toBeTruthy();
    await expect(verifyWebhook(body, `t=${t + 1},v1=${v1}`, secret, { now: t })).rejects.toThrow(
      /No signature matches/,
    );
  });

  it("refuses a missing or malformed header, and a parsed body", async () => {
    const malformed = [
      undefined,
      null,
      "",
      `v1=${v1}`,
      `t=${t}`,
      `t=soon,v1=${v1}`,
      `t=${t},v1=${v1.slice(1)}`,
      `t=${t}=999,v1=${v1}`,
      `t=${t},v1=${v1}=junk`,
    ];
    for (const bad of malformed) {
      await expect(verifyWebhook(body, bad, secret, { now: t })).rejects.toThrow(WebhookVerificationError);
    }
    // A body parser that skipped the request leaves `{}` or undefined: the sender chose that, so it is a 400.
    for (const parsed of [JSON.parse(body), {}, undefined]) {
      await expect(verifyWebhook(parsed as unknown as string, header, secret, { now: t })).rejects.toThrow(
        WebhookVerificationError,
      );
    }
    await expect(verifyWebhook({} as unknown as string, header, secret, { now: t })).rejects.toThrow(
      /raw request body/,
    );
    await expect(verifyWebhook(body, header, "", { now: t })).rejects.toThrow(/secret/);
  });

  it("refuses a signed body that is not a JSON object", async () => {
    const sign = async (raw: string) => {
      const key = await crypto.subtle.importKey(
        "raw",
        new TextEncoder().encode(secret),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"],
      );
      const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${t}.${raw}`));
      return `t=${t},v1=${Buffer.from(mac).toString("hex")}`;
    };
    expect(await sign(body)).toBe(header);
    await expect(verifyWebhook("[1]", await sign("[1]"), secret, { now: t })).rejects.toThrow(/not a webhook event/);
    await expect(verifyWebhook("null", await sign("null"), secret, { now: t })).rejects.toThrow(/not a webhook event/);
    await expect(verifyWebhook("{", await sign("{"), secret, { now: t })).rejects.toThrow(/not JSON/);
    const withBom = `\uFEFF${body}`;
    await expect(verifyWebhook(withBom, await sign(withBom), secret, { now: t })).rejects.toThrow(/not JSON/);
  });
});
