// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import {
  type Attributes,
  type Context,
  context,
  type Span,
  SpanKind,
  SpanStatusCode,
  type TracerProvider,
  trace,
} from "@opentelemetry/api";
import type { CallEvent, NovitoraEvent, RetryEvent, RunEvent } from "./events.js";
import { checkNames } from "./options.js";
import { VERSION } from "./version.js";
import "./web-events.js";

/** A download that nobody reads to its end never ends here either. So many may wait, then the oldest is forgotten. */
const MOST_OPEN = 1000;

interface Try {
  began: number;
  ended: number;
  /** When the next one began. */
  next: number;
  event: RetryEvent;
}

/**
 * Hands the events of a client on to OpenTelemetry, for the monitoring that your program has already:
 *
 * ```ts
 * import { openTelemetry } from "@novitora/sdk/otel";
 *
 * const novitora = new Novitora({ onEvent: openTelemetry() });
 * ```
 *
 * A `run()` becomes a span, below it is one for each request, and below that one for each of its tries, with the names
 * that OpenTelemetry has for HTTP. The whole address is left out on purpose, because whoever knows a link has the file.
 * It needs `@opentelemetry/api`, and does nothing until your program has set up OpenTelemetry.
 */
export const openTelemetry = (options: { tracerProvider?: TracerProvider } = {}): ((event: NovitoraEvent) => void) => {
  checkNames(options, { tracerProvider: true });
  const tracer = (options.tracerProvider ?? trace).getTracer("@novitora/sdk", VERSION);
  const runs = new Map<number, Span>();
  const tries = new Map<number, Try[]>();

  const onRun = (event: RunEvent): void => {
    if (event.state === "started") {
      runs.set(event.run, tracer.startSpan(`novitora ${event.tool}`, { attributes: { "novitora.tool": event.tool } }));
      return;
    }
    const span = runs.get(event.run);
    runs.delete(event.run);
    span?.setAttributes(
      known({
        "novitora.state": event.state,
        "novitora.job.id": event.job_id,
        "novitora.batch.id": event.batch_id,
        "error.type": event.code ?? event.error,
      }),
    );
    if (event.error && event.state !== "stopped") span?.setStatus({ code: SpanStatusCode.ERROR });
    span?.end();
  };

  const onRetry = (event: RetryEvent): void => {
    const ended = Date.now();
    const known = tries.get(event.call_id) ?? [];
    known.push({ began: ended - event.ms, ended, next: ended + event.wait_ms, event });
    tries.set(event.call_id, known);
    if (tries.size > MOST_OPEN) tries.delete(tries.keys().next().value as number);
  };

  const onCall = (event: CallEvent): void => {
    const ended = Date.now();
    const failed = tries.get(event.call_id) ?? [];
    tries.delete(event.call_id);
    const began = Math.min(ended - event.ms, failed[0]?.began ?? ended);
    const above = runs.get(event.run);
    const parent = above ? trace.setSpan(context.active(), above) : context.active();
    const attributes = known({
      "novitora.attempts": event.attempts,
      "novitora.request_id": event.request_id,
      "error.type": event.error && typeOf(event), // a repeated DELETE that finds nothing has done its work
    });
    const call = tracer.startSpan(`novitora ${event.call}`, { startTime: began, attributes }, parent);
    const inside = trace.setSpan(parent, call);
    for (const [at, one] of failed.entries())
      onTry(one.event, at, typeOf(one.event) ?? one.event.reason, one.began, one.ended, inside);
    // It can have been stopped in the pause before the next try.
    if (event.attempts > failed.length)
      onTry(event, failed.length, typeOf(event), Math.min(failed.at(-1)?.next ?? began, ended), ended, inside);
    if (event.error) call.setStatus({ code: SpanStatusCode.ERROR });
    call.end(ended);
  };

  const onTry = (
    event: CallEvent | RetryEvent,
    before: number,
    error: string | undefined,
    startTime: number,
    endTime: number,
    parent: Context,
  ): void => {
    const [method = "", path = ""] = event.call.split(" ");
    const isOurs = path.startsWith("/");
    const [, address, port] = event.host.match(/^(.*?)(?::(\d+))?$/) ?? [];
    const attributes = known({
      "http.request.method": method,
      "url.template": isOurs ? path : undefined,
      "server.address": address,
      "server.port": Number(port ?? 443),
      "http.response.status_code": event.status,
      "http.request.resend_count": before || undefined,
      "error.type": error,
      "novitora.request_id": event.request_id,
    });
    const span = tracer.startSpan(
      isOurs ? event.call : method,
      { kind: SpanKind.CLIENT, startTime, attributes },
      parent,
    );
    if (error) span.setStatus({ code: SpanStatusCode.ERROR });
    span.end(endTime);
  };

  return (event) => {
    if (event.type === "run") onRun(event);
    else if (event.type === "retry") onRetry(event);
    else if (event.type === "call") onCall(event);
  };
};

/** As OpenTelemetry wants it: the status when that is the error, and else its class. */
const typeOf = (event: { status?: number; error?: string }): string | undefined =>
  event.status !== undefined && event.status >= 300 ? String(event.status) : event.error;

const known = (attributes: Attributes): Attributes =>
  Object.fromEntries(Object.entries(attributes).filter(([, value]) => value !== undefined));
