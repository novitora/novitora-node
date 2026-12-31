// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import type { NovitoraEvent, openEvents } from "./events.js";

/** What the library needs from `fetch`. The global one fits; so does any other with these few options. */
export type FetchLike = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body?: string | Blob;
    signal?: AbortSignal;
    redirect: "manual";
  },
) => Promise<Response>;

/** Incremental SHA-256 hasher, native in Node.js and plain JavaScript in browsers. */
export interface Hasher {
  update(chunk: Uint8Array): void;
  digest(): Uint8Array;
}

/**
 * The part that differs between places to run in. The Node.js build replaces `fetch` with one that uses the
 * system's proxy and certificates (see `node-fetch.ts`); everywhere else it is the global one. And it has the
 * events at hand, with a log that `NOVITORA_LOG=debug` switches on (see `node-log.ts`).
 */
export const runtime: {
  fetch: FetchLike | undefined;
  events?: (onEvent?: (event: NovitoraEvent) => void) => ReturnType<typeof openEvents>;
  hasher?: () => Hasher;
  /** Why a connection failed, to go on after `The connection to … failed`. Node.js can say more about it. */
  reason: (cause: unknown) => string;
} = {
  fetch: typeof fetch === "function" ? (url, init) => fetch(url, init) : undefined,
  reason: (cause) => (cause instanceof Error && cause.message ? `: ${cause.message}` : "."),
};

/** Such as `Node.js/26`, `Cloudflare-Workers` or the long text of a browser, and empty where nobody says. */
const agent = (): string => (globalThis as { navigator?: { userAgent?: string } }).navigator?.userAgent ?? "";

/** True in Deno and in Supabase, which is made of it. */
export const inDeno = (): boolean => /^Deno\//.test(agent());

/** True inside a web page or a web worker, where every visitor can read what the code holds. */
export const inWebPage = (): boolean => {
  const scope = globalThis as { document?: unknown; window?: unknown; WorkerGlobalScope?: unknown };
  if (scope.window !== undefined && scope.document !== undefined) return true;
  // Cloudflare and Deno have worker scopes too, but no visitor reads their code.
  return typeof scope.WorkerGlobalScope === "function" && /^Mozilla\//.test(agent());
};

/**
 * True where one run can wait for another, because all that was begun comes to an end. Not so in a Cloudflare Worker: a
 * request that only waits for another one is taken for dead, and one that its visitor leaves stops where it is, and
 * would keep its places for good.
 */
export const canWaitForOthers = (): boolean => /^(Node\.js|Bun|Deno|Mozilla)\b/.test(agent());

/** The runtime and the system, such as `Node.js/26.1.0; linux x64`: a fault can be in one of them alone. */
export const surroundings = (): string => {
  const { process } = globalThis as {
    process?: { versions?: { node?: string }; platform?: string; arch?: string };
  };
  const name = agent().replace(/[();]/g, "") || "unknown";
  const node = process?.versions?.node;
  // Node.js gives only its first number there. Bun and Deno call themselves Node.js in `process`, but not there.
  const runtime = node && /^(Node\.js|unknown)/.test(name) ? `Node.js/${node}` : name;
  return [runtime, [process?.platform, process?.arch].filter(Boolean).join(" ")].filter(Boolean).join("; ");
};

export const env = (name: string): string | undefined => {
  try {
    const value = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.[name];
    return value?.trim() || undefined;
  } catch {
    return undefined;
  }
};
