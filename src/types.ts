// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import type { paths } from "./generated/openapi.js";

type JsonOf<R> = R extends { content: { "application/json": infer T } } ? T : never;

type ConvertOperation = paths["/v1/convert/{source}/{target}"]["post"];
type ConvertForm = NonNullable<ConvertOperation["requestBody"]>["content"]["multipart/form-data"];

/** The body of a conversion that finished within the API's wait window (HTTP 200). */
export type ConvertCompletedResponse = JsonOf<ConvertOperation["responses"][200]>;
/** The body of a conversion still running when the wait window closed (HTTP 202). */
export type ConvertAcceptedResponse = JsonOf<ConvertOperation["responses"][202]>;

/** A warning on a file that was accepted, such as a damaged slide; the result may miss that part. */
export type Notice = NonNullable<ConvertCompletedResponse["notice"]>;

/** What `remove-metadata` took out of a picture and what it left, measured by reading the picture before and after. */
export type MetadataReport = NonNullable<
  JsonOf<paths["/v1/operations/remove-metadata"]["post"]["responses"][200]>["data"]
>;

type Switch = "true" | "false";

/**
 * The API spells some form switches as the strings "true" and "false" (`keepAllAudio`, `pageNumbers`, ...). The
 * client sends a boolean as that same word, so each of them also takes `true` or `false`.
 */
type BooleanSwitches<T> = {
  [K in keyof T]: [Exclude<T[K], undefined>] extends [Switch]
    ? [Switch] extends [Exclude<T[K], undefined>]
      ? T[K] | boolean
      : T[K]
    : T[K];
};

/**
 * Per-conversion options, named as the API names them. Which ones a pair takes is listed by
 * `formats.list()`; the API refuses an option a pair does not take.
 */
export type ConversionOptions = BooleanSwitches<
  Omit<ConvertForm, "file" | "fileUrl" | "webhookUrl" | "webhookSecret" | "outputFormat">
>;

type JobStatusResponse = JsonOf<paths["/v1/jobs/{fileId}"]["get"]["responses"][200]>;

/** A job as `GET /v1/jobs/{fileId}` describes it. */
export type JobStatus = JobStatusResponse & {
  fileId?: string;
  /** Machine-readable failure reason, when the API sends one. */
  reason?: string;
};

/** The answer of `DELETE /v1/jobs/{fileId}/files`. */
export type DeleteFilesResponse = JsonOf<paths["/v1/jobs/{fileId}/files"]["delete"]["responses"][200]>;

/** Every conversion the API offers, with the options each one takes. */
export type FormatsResponse = JsonOf<paths["/v1/formats"]["get"]["responses"][200]>;
export type ConversionPair = FormatsResponse["conversions"][number];

/** A pre-signed conversion URL from `sign()`. */
export type SignedUrl = JsonOf<paths["/v1/sign"]["get"]["responses"][200]>;

/** The API wallet balance from `credits.retrieve()` (`GET /v1/credits`). */
export type CreditsResponse = JsonOf<paths["/v1/credits"]["get"]["responses"][200]>;

type Webhooks = paths["/v1/webhooks"];

/** What `webhooks.create()` takes: the endpoint's https address, and optionally its events and a description. */
export type WebhookEndpointParams = NonNullable<Webhooks["post"]["requestBody"]>["content"]["application/json"];
/** A webhook endpoint just created, with its signing `secret`: the only time the API shows it. */
export type WebhookEndpointWithSecret = JsonOf<Webhooks["post"]["responses"][201]>;
/** A webhook endpoint as `webhooks.list()` shows it, without its secret. */
export type WebhookEndpoint = JsonOf<Webhooks["get"]["responses"][200]>["data"][number];
/** One delivery attempt from `webhooks.deliveries()`. */
export type WebhookDelivery = JsonOf<paths["/v1/webhooks/deliveries"]["get"]["responses"][200]>["data"][number];
/** The answer of `webhooks.resendDelivery()`. */
export type WebhookResendResponse = JsonOf<paths["/v1/webhooks/deliveries/{id}/resend"]["post"]["responses"][202]>;

/** The two events a webhook receives, both of a job ending. */
export type WebhookEventType = "job.completed" | "job.failed";

/** The body of a webhook request, as `verifyWebhook()` returns it once the signature checks out. */
export type WebhookEvent =
  | {
      /** `evt_<fileId>`: the same on every attempt, so use it to drop a repeat. */
      id: string;
      type: "job.completed";
      createdAt: string;
      data: {
        fileId: string;
        status: "completed";
        fileName?: string;
        /** Signed at each attempt; it lasts an hour. */
        downloadLink: string;
        downloadExpiresAt?: string;
      };
    }
  | {
      id: string;
      type: "job.failed";
      createdAt: string;
      data: { fileId: string; status: "failed"; reason?: string; message: string };
    };

/** Every operation `operations.run()` takes, with the files and options each one takes. Needs no API key. */
export type OperationsResponse = JsonOf<paths["/v1/operations"]["get"]["responses"][200]>;
export type OperationInfo = OperationsResponse["operations"][number];

/** The operations this version of the library knows: `"merge"`, `"split"`, `"ocr"`, `"compress-pdf"`, ... */
export type OperationName = {
  [P in keyof paths]: P extends `/v1/operations/${infer N}` ? N : never;
}[keyof paths];

type OperationForm<N extends OperationName> = NonNullable<
  paths[`/v1/operations/${N}`]["post"]["requestBody"]
>["content"]["multipart/form-data"];

/** An operation's options, named as the API names them (`order`, `splitAfter`, `language`, ...). */
export type OperationOptions<N extends OperationName> = BooleanSwitches<
  Omit<OperationForm<N>, "file" | "files" | "outputFormat">
>;
