// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { NovitoraError } from "./errors.js";
import type { CallSpec, RequestOptions, Transport } from "./transport.js";

/** One page of a list, as the API sends it. */
export interface Page<T> {
  data: T[];
  /** Leads to the next page; null on the last one. */
  next_cursor: string | null;
}

/**
 * A list. `await` gives its first page, `for await` goes through everything:
 *
 * ```ts
 * const page = await novitora.jobs.list({ limit: 20 });
 * for await (const job of novitora.jobs.list({ status: "failed" })) console.log(job.id);
 * ```
 */
export class Pages<T> implements AsyncIterable<T>, PromiseLike<Page<T>> {
  readonly #load: (cursor?: string, own?: RequestOptions) => Promise<Page<T>>;
  readonly #begin: () => RequestOptions;

  constructor(client: Transport, call: CallSpec, options: RequestOptions) {
    this.#load = async (cursor, own = options) => {
      const query = cursor === undefined ? call.query : { ...call.query, cursor };
      const page = await client.json<Page<T>>({ ...call, query }, own);
      if (!Array.isArray(page.data)) throw new NovitoraError("This came instead of a list: an answer without `data`.");
      return page;
    };
    this.#begin = () => client.asOne(options);
  }

  // biome-ignore lint/suspicious/noThenProperty: a list is awaited for its first page, on purpose.
  then<A = Page<T>, B = never>(
    resolve?: ((page: Page<T>) => A | PromiseLike<A>) | null,
    reject?: ((reason: unknown) => B | PromiseLike<B>) | null,
  ): Promise<A | B> {
    return this.#load().then(resolve, reject);
  }

  async *[Symbol.asyncIterator](): AsyncIterator<T> {
    const own = this.#begin();
    let page = await this.#load(undefined, own);
    const seen = new Set<string>();
    for (;;) {
      yield* page.data;
      if (!page.next_cursor) return;
      // It would go on for ever.
      if (seen.has(page.next_cursor)) throw new NovitoraError("The list leads to the same page again.");
      seen.add(page.next_cursor);
      page = await this.#load(page.next_cursor, own);
    }
  }
}
