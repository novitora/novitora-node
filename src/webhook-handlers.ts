// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import type { Batch } from "./batches.js";
import type { Job } from "./client.js";
import { NovitoraError, WebhookVerificationError } from "./errors.js";
import { checkNames } from "./options.js";
import { env } from "./runtime.js";
import { memory } from "./webhook-memory.js";
import { verifyWebhook, type WebhookEvent, type WebhookHeaders } from "./webhooks.js";

// An entry of its own, `@novitora/sdk/webhooks`: a web page never needs it. Nothing from Node.js in here, so that it
// runs in Cloudflare Workers too, and no framework: their types are described as far as they are used.
export { NovitoraError, WebhookVerificationError } from "./errors.js";
export type { VerifyWebhookOptions, WebhookEvent, WebhookHeaders } from "./webhooks.js";
export { verifyWebhook } from "./webhooks.js";

const JOB_EVENTS = ["job.succeeded", "job.failed", "job.canceled", "webhook.test"] as const;
const BATCH_EVENTS = ["batch.finished", "batch.canceled"] as const;

/** One function for each kind of event you want. It gets the job or the batch, and the whole event after it. */
export type WebhookHandlers = {
  [Type in (typeof JOB_EVENTS)[number]]?: (job: Job, event: WebhookEvent<Job>) => unknown;
} & {
  [Type in (typeof BATCH_EVENTS)[number]]?: (batch: Batch, event: WebhookEvent<Batch>) => unknown;
};

/**
 * Where the ids of events are kept that were here before, for a program that runs on several servers. One store belongs
 * to one address: an event has the same id at each of yours.
 */
export interface WebhookStore {
  /**
   * Takes an event for so many seconds, in one step, so that only one of two callers can have it. Answer `"new"` when it
   * is yours now, `"done"` when it was marked as done, and anything else, or nothing, while somebody has it.
   */
  take(id: string, seconds: number): Awaitable<string | null | undefined>;
  /** Marks it as done, and remembers that for so many seconds. */
  done(id: string, seconds: number): unknown;
  /** Gives it back: your function failed, so the next try may have it. */
  free(id: string): unknown;
}

export interface WebhookHandlerOptions {
  /**
   * The webhook's secret (`whsec_…`), or `NOVITORA_WEBHOOK_SECRET` when left out. While you change it, give the old and
   * the new one: a list, or one text with a space between them.
   */
  secret?: string | readonly (string | undefined)[] | undefined;
  /** Instead of a secret: the list in `(await webhooks.publicKeys()).public_keys`. One that fits is enough. */
  publicKeys?: string | readonly string[] | undefined;
  /** Goes with `publicKeys`: the webhook's id, or `webhook_endpoint_id` of `account.get()` for a job's own `webhook_url`. */
  endpointId?: string | undefined;
  /**
   * Seconds the call may be old, or early, 0 or more. 300 when left out, and that fits every call: each try is signed
   * with the time it goes out, also one that comes hours later or by hand. With more, somebody who has seen an old call
   * can send it to you again.
   */
  tolerance?: number | undefined;
  /**
   * For more than one server. When left out, each handler remembers for itself: make it once, not anew for each call.
   */
  store?: WebhookStore | undefined;
  /** Hears of everything that went wrong, with the event when it is known. When left out, it goes to `console.error`. */
  onError?: ((error: unknown, event?: WebhookEvent<unknown>) => unknown) | undefined;
}

type Awaitable<Value> = Value | PromiseLike<Value>;
interface Answer {
  status: number;
  text: string;
}

const OPTIONS = {
  secret: true,
  publicKeys: true,
  endpointId: true,
  tolerance: true,
  store: true,
  onError: true,
} satisfies Record<keyof WebhookHandlerOptions, true>;

/** Seconds an event stays taken. A server that dies in the middle, or a Worker that is stopped, never gives it back. */
const TAKEN = 10 * 60;
/** From then on nobody gives it back any more: on a slow way to the store, it could be the next try's by then. */
const LATE = TAKEN - 60;
/** As long as the API can send an event again by hand. */
const REMEMBERED = 30 * 24 * 3600;
/** An event has a few kilobytes. Whoever sends more than this is not us, and may not fill the memory. */
const MOST_BYTES = 10 * 1024 * 1024;

class TooLarge extends WebhookVerificationError {}
class StoreFailed extends NovitoraError {}

/** One line for whoever reads the log, and only for a function of theirs that failed the whole error. */
const say = (error: unknown, event?: WebhookEvent<unknown>): void => {
  if (event && !(error instanceof StoreFailed)) {
    console.error(`Novitora webhook: your function for ${event.type} failed at ${event.id}. We send it again.`, error);
  } else console.error(`Novitora webhook: ${error instanceof Error ? error.message : String(error)}`);
};

const secretsOf = (secret: WebhookHandlerOptions["secret"]): string[] | undefined =>
  secret === undefined
    ? undefined
    : [secret].flat().flatMap((one) =>
        String(one ?? "")
          .split(/[\s,]+/)
          .filter(Boolean),
      );

/** What both handlers do. `read` gives the body as it arrived, or says what took it away. */
const answering = (handlers: WebhookHandlers, options: WebhookHandlerOptions) => {
  checkNames(options, OPTIONS);
  const functions = new Map<string, (data: unknown, event: WebhookEvent<unknown>) => unknown>();
  for (const [type, one] of Object.entries(handlers) as [string, unknown][]) {
    if (one === undefined) continue;
    if (typeof one !== "function")
      throw new NovitoraError(`What stands beside ${JSON.stringify(type)} is no function.`);
    functions.set(type, one as (data: unknown, event: WebhookEvent<unknown>) => unknown);
    // No mistake for sure: the API can have a kind of event that is newer than this version.
    if (![...JOB_EVENTS, ...BATCH_EVENTS].includes(type as never))
      console.warn(`Novitora webhook: this version knows no event ${JSON.stringify(type)}. Is it a slip?`);
  }
  const { store = memory(), onError = say, publicKeys, endpointId, tolerance } = options;
  const tell = async (error: unknown, event?: WebhookEvent<unknown>): Promise<void> => {
    try {
      await onError(error, event);
    } catch (another) {
      say(error, event);
      console.error("Novitora webhook: onError failed itself.", another);
    }
  };
  const kept = async (name: "take" | "done" | "free", event: WebhookEvent<unknown>, seconds = 0): Promise<unknown> => {
    try {
      return await (name === "free" ? store.free(event.id) : store[name](event.id, seconds));
    } catch (cause) {
      const error = new StoreFailed(`The store's ${name}() failed: ${cause}`, { cause });
      await tell(error, event);
      throw error;
    }
  };

  return async (read: () => Promise<string | Uint8Array>, headers: WebhookHeaders): Promise<Answer> => {
    let event: WebhookEvent<unknown>;
    try {
      const secret = secretsOf(options.secret ?? (publicKeys ? undefined : (env("NOVITORA_WEBHOOK_SECRET") ?? "")));
      if (!secret?.length && !publicKeys) {
        throw new NovitoraError("There is no secret. Set NOVITORA_WEBHOOK_SECRET, or give the handler a `secret`.");
      }
      event = await verifyWebhook<unknown>(await read(), headers, {
        secret: secret?.length ? secret : undefined,
        publicKeys,
        endpointId,
        tolerance,
      });
      if (typeof event.id !== "string" || !event.id) throw new WebhookVerificationError("The event has no id.");
    } catch (error) {
      await tell(error);
      // What is wrong with the call may be read by whoever sent it. What is wrong with this server is only in its log.
      if (error instanceof WebhookVerificationError)
        return { status: error instanceof TooLarge ? 413 : 400, text: error.message };
      return { status: 500, text: "This address is not set up right. The log of its server says why." };
    }

    const run = functions.get(event.type);
    if (!run) return { status: 200, text: "Nothing here waits for this kind of event." };
    const began = Date.now();
    try {
      const state = await kept("take", event, TAKEN);
      if (state === "done") return { status: 200, text: "This event was here before." };
      if (state !== "new") return { status: 409, text: "This event is being worked on." };
    } catch {
      return { status: 500, text: "This server cannot look up which events it had." };
    }
    try {
      await run(event.data, event);
    } catch (error) {
      if (Date.now() - began < LATE * 1000) await kept("free", event).catch(() => {});
      await tell(error, event);
      return { status: 500, text: "The work on this event failed." };
    }
    // The work is done, whatever the store says: another try would do it twice.
    await kept("done", event, REMEMBERED).catch(() => {});
    return { status: 200, text: "ok" };
  };
};

const ONLY_POST: Answer = { status: 405, text: "This address takes webhooks from Novitora, sent with POST." };
const HEADERS = { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" };
const wasRead = (advice: string): NovitoraError =>
  new NovitoraError(`Something read the body before the handler, so its signature cannot be checked. ${advice}`);

const brokeOff = (): WebhookVerificationError => new WebhookVerificationError("The call broke off before its end.");

/** Puts a body together, and stops when it is too large. It copies, because millions of tiny pieces fill the memory. */
const collector = () => {
  let all = new Uint8Array(16 * 1024);
  let size = 0;
  return {
    add(chunk: Uint8Array | string) {
      const bytes = typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk;
      const before = size;
      size += bytes.length;
      if (size > MOST_BYTES) throw new TooLarge("The body is too large for an event.");
      if (size > all.length) {
        const larger = new Uint8Array(Math.max(size, 2 * all.length));
        larger.set(all.subarray(0, before));
        all = larger;
      }
      all.set(bytes, before);
    },
    all: () => all.subarray(0, size),
  };
};

/** The web's own `Request`, or what a framework gives its functions with the request inside. */
export type WebhookCall = Request | { request: Request } | { req: { raw: Request } };

const isRequest = (value: unknown): value is Request => {
  const one = value as Partial<Request> | null | undefined;
  return typeof one?.method === "string" && typeof one.headers?.get === "function";
};

const readRequest = async (request: Request, inHono: boolean): Promise<Uint8Array> => {
  if (request.bodyUsed || request.body?.locked) {
    if (request.headers.get("content-length") === "0") return new Uint8Array();
    throw wasRead(
      inHono
        ? "In Hono, put this route above every middleware that reads the body, and do not call c.req.json() yourself."
        : "Do not call request.json() or request.text() yourself, or do it with request.clone().",
    );
  }
  const body = collector();
  const reader = request.body?.getReader();
  for (;;) {
    const piece = await reader?.read().catch(() => {
      throw brokeOff();
    });
    if (!piece || piece.done) return body.all();
    try {
      body.add(piece.value);
    } catch (error) {
      reader?.cancel().catch(() => {});
      throw error;
    }
  }
};

/**
 * Takes our calls wherever a server speaks the web's own `Request`: Next.js, Cloudflare Workers, Deno, Bun, SvelteKit,
 * Astro, Hono and others. It checks the signature, skips an event that was here before, and runs your function for its
 * kind. When that fails, we send the event again.
 *
 * ```ts
 * export const POST = webhookHandler({
 *   "job.succeeded": async (job) => saveInvoice(job.reference, job.download_url),
 * });
 * ```
 *
 * We wait 15 seconds for the answer, so put long work into a queue.
 */
export const webhookHandler = (
  handlers: WebhookHandlers,
  options: WebhookHandlerOptions = {},
): ((call: WebhookCall) => Promise<Response>) => {
  const answer = answering(handlers, options);
  return async (call) => {
    const inside = call as { request?: unknown; req?: { raw?: unknown } } | undefined;
    const request = [call, inside?.request, inside?.req?.raw].find(isRequest);
    if (!request) {
      throw new NovitoraError(
        "webhookHandler() needs the web's own Request. For Express, Fastify and http take nodeWebhookHandler().",
      );
    }
    const { status, text } =
      request.method === "POST"
        ? await answer(() => readRequest(request, request === inside?.req?.raw), request.headers)
        : ONLY_POST;
    return new Response(text, { status, headers: status === 405 ? { ...HEADERS, allow: "POST" } : HEADERS });
  };
};

/** A request of Node's own server, of Express or of Fastify, as far as the handler looks at it. */
export interface NodeWebhookRequest {
  method?: string | undefined;
  headers: Record<string, string | string[] | undefined>;
  body?: unknown;
  rawBody?: unknown;
}
/** The answer of Node's own server or of Express, as far as the handler uses it. */
export interface NodeWebhookResponse {
  statusCode: number;
  setHeader(name: string, value: string): unknown;
  end(text: string): unknown;
}
/** The answer of Fastify, as far as the handler uses it. */
export interface FastifyWebhookReply {
  code(status: number): unknown;
  header(name: string, value: string): unknown;
  send(text: string): unknown;
}

interface Stream {
  readableDidRead?: boolean;
  readableEnded?: boolean;
  destroyed?: boolean;
  on(name: string, listener: (value: never) => void): unknown;
  off(name: string, listener: (value: never) => void): unknown;
  pause(): unknown;
}

const readStream = (stream: Stream): Promise<Uint8Array> =>
  new Promise((resolve, reject) => {
    const body = collector();
    const stop = (error: unknown) => {
      stream.off("data", data);
      stream.pause();
      reject(error);
    };
    const data = (chunk: Uint8Array | string) => {
      try {
        body.add(chunk);
      } catch (error) {
        stop(error);
      }
    };
    stream.on("end", () => resolve(body.all()));
    // Stays, because an "error" that nobody hears ends the program.
    stream.on("error", () => stop(brokeOff()));
    stream.on("close", () => stop(brokeOff()));
    stream.on("data", data);
  });

const readNode = async (request: NodeWebhookRequest, advice: string): Promise<string | Uint8Array> => {
  const length = request.headers["content-length"];
  let isEmpty = length !== undefined && Number(length) === 0;
  for (const name of ["rawBody", "body"] as const) {
    let given: unknown;
    try {
      given = request[name];
    } catch {
      continue; // Vercel parses it only when somebody looks, and throws when it is no JSON.
    }
    if (typeof given !== "string" && !ArrayBuffer.isView(given)) continue;
    if (typeof given === "string" ? given : given.byteLength > 0) return given as string | Uint8Array;
    isEmpty ||= length === undefined;
  }
  // Express 4 says `{}` for a body that nobody has read, so only the stream itself knows.
  const stream = ((request as { raw?: unknown }).raw ?? request) as Partial<Stream>;
  if (typeof stream.on !== "function" || stream.readableDidRead || stream.readableEnded) {
    // Without this, an empty call of a stranger would look like a mistake of this server.
    if (isEmpty) return "";
    throw wasRead(advice);
  }
  if (stream.destroyed) {
    stream.on("error", () => {}); // it can still be on its way, and one that nobody hears ends the program
    throw brokeOff(); // there will be no "end" and no "close" any more
  }
  return readStream(stream as Stream);
};

const adviceFor = (request: object, response: object): string => {
  const has = (one: object, name: string) => typeof (one as Record<string, unknown>)[name] === "function";
  if (has(response, "code") && has(response, "send"))
    return 'In Fastify, call addContentTypeParser("application/json", { parseAs: "buffer" }, (request, body, done) => done(null, body)) in the same register() as this route.';
  if (has(response, "revalidate"))
    return "In Next.js, add `export const config = { api: { bodyParser: false } }` to this file.";
  if (has(request, "app"))
    return "In Express, move the line app.post(…, nodeWebhookHandler(…)) above app.use(express.json()).";
  return "Call the handler before anything else reads the request.";
};

/**
 * The same as `webhookHandler()` for Node's own servers: Express, Fastify and plain `http`.
 *
 * ```ts
 * app.post("/novitora", nodeWebhookHandler({ "job.succeeded": async (job) => saveInvoice(job.reference) }));
 * app.use(express.json()); // after it: the handler needs the body as it arrived
 * ```
 */
export const nodeWebhookHandler = (
  handlers: WebhookHandlers,
  options: WebhookHandlerOptions = {},
): ((request: NodeWebhookRequest, response: NodeWebhookResponse | FastifyWebhookReply) => Promise<void>) => {
  const answer = answering(handlers, options);
  return async (request, response) => {
    if (isRequest(request) || !response) {
      throw new NovitoraError("nodeWebhookHandler() needs a request and a response of Node.js. Take webhookHandler().");
    }
    const { status, text } =
      request.method === "POST"
        ? await answer(() => readNode(request, adviceFor(request, response)), request.headers)
        : ONLY_POST;
    const headers: Record<string, string> = { ...HEADERS };
    if (status === 405) headers.allow = "POST";
    if (status === 413) headers.connection = "close"; // the rest of it is still on its way
    if ("code" in response) {
      response.code(status);
      for (const [name, value] of Object.entries(headers)) response.header(name, value);
      response.send(text);
    } else if (!(response as { headersSent?: boolean }).headersSent) {
      response.statusCode = status;
      for (const [name, value] of Object.entries(headers)) response.setHeader(name, value);
      response.end(text);
    }
  };
};
