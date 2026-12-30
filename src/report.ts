// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { FACTS, NovitoraError } from "./errors.js";
import { surroundings } from "./runtime.js";
import { VERSION } from "./version.js";
import type { Facts } from "./watch.js";

/** What helps to find a fault, and nothing that is secret. Fields that are not known are left out, and new ones can come. */
export interface ErrorReport {
  library: string;
  version: string;
  /** The language, the runtime and the system, such as `Node.js/26.1.0; linux x64`. */
  runtime: string;
  error: string;
  code?: string;
  /** The HTTP status. */
  status?: number;
  request_id?: string;
  job_id?: string;
  batch_id?: string;
  /** The request that failed, without ids: `POST /v1/tools/convert`. */
  call?: string;
  attempts?: number;
  /** How long the request took, with all tries, or for a job that failed the job. */
  ms?: number;
}

/** What may stand in a field, where it is more than a word. */
const DOTTED = /^[\w.:[\]-]+$/;
const FORMS: Record<string, RegExp> = {
  call: /^[A-Z_-]+ [\w{}/-]+$/,
  tool: /^[\w{}-]+$/,
  host: DOTTED,
  request_id: DOTTED,
  version: DOTTED,
  runtime: /^[\x20-\x7e]+$/,
};
/** A key or a webhook's secret, however it got there: a server can answer with what it was sent. */
const SECRET = /(nvt|whsec)_/i;

/** The words in our addresses. Anything else in one is an id, or something that a caller put there. */
const WORDS =
  /^(v1|account|batches|deliveries|files|fonts|formats|jobs|passes|tools|webhooks|webhook-(public-keys|secret)|import|start-upload|content|cancel|outputs|resend|rotate-secret|test)$/;

/** A call without ids: `GET /v1/jobs/{id}`. */
export const nameOf = ([method = "", path = ""]: readonly string[]): string => {
  if (!path) return `${method} ${method === "GET" ? "{result}" : "{upload}"}`;
  const parts = path.replace(/[?#].*/, "").split("/");
  // Behind `batches` stands a tool only where a batch is started, and the id of one everywhere else.
  const starts = (at: number) => parts[at - 1] === "batches" && method === "POST" && at === parts.length - 1;
  const isTool = (at: number) => (parts[at - 1] === "tools" || starts(at)) && /^[a-z0-9-]+$/.test(parts[at] ?? "");
  return `${method} ${parts.map((part, at) => (!part || WORDS.test(part) || isTool(at) ? part : "{id}")).join("/")}`;
};

/** The fields on the list, and those only. A value that looks like something else is left out. */
export const onlyKnown = (list: string, fields: Record<string, unknown>): Record<string, string | number> => {
  const known: Record<string, string | number> = {};
  for (const name of list.split(" ")) {
    const value = fields[name];
    if (typeof value === "number") {
      if (Number.isFinite(value)) known[name] = Math.round(value);
    } else if (typeof value === "string" && value.length <= 255 && !SECRET.test(value))
      if ((FORMS[name] ?? /^[\w-]+$/).test(value)) known[name] = value;
  }
  return known;
};

/**
 * What we need to look for a fault, for a mail to us or an issue: `JSON.stringify(errorReport(error))`. It has no key, no
 * link, no file name and not the error's words, because those can repeat what you sent.
 */
export const errorReport = (error: unknown): ErrorReport => {
  const own = (error instanceof NovitoraError ? error : {}) as Partial<NovitoraError> & Record<string, unknown>;
  const failed = (own as { [FACTS]?: Facts })[FACTS]?.();
  return onlyKnown("library version runtime error code status request_id job_id batch_id call attempts ms", {
    library: "novitora-node",
    version: VERSION,
    runtime: surroundings(),
    error: classOf(error),
    code: own.code,
    status: own.status,
    request_id: own.requestId,
    job_id: own.job?.id,
    batch_id: own.batch?.id,
    call: failed && nameOf(failed.to),
    attempts: failed?.attempts,
    ms: failed ? failed.ms : durationOf(own.job),
  }) as unknown as ErrorReport;
};

/** From the moment it was accepted to its end. */
const durationOf = (job: NovitoraError["job"]): number | undefined =>
  job?.finished_at ? Date.parse(job.finished_at) - Date.parse(job.created_at) : undefined;

export const classOf = (error: unknown): string => (error instanceof Error ? error.name : typeof error);
