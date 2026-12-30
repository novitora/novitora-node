// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).

/** What one server remembers for itself: at most so many events, at about 200 bytes each. */
export const memory = (most = 100_000) => {
  const events = new Map<string, { state: string; until: number }>();
  const keep = (id: string, state: string, seconds: number): void => {
    const now = Date.now();
    events.delete(id); // so that it stands at the end, behind all older ones
    for (const [old, one] of events) {
      if (events.size < most) break;
      if (one.state === "done" || one.until <= now) events.delete(old);
    }
    events.set(id, { state, until: now + seconds * 1000 });
  };
  return {
    events,
    take(id: string, seconds: number): string {
      const one = events.get(id);
      if (one && one.until > Date.now()) return one.state;
      keep(id, "running", seconds);
      return "new";
    },
    done: (id: string, seconds: number): void => keep(id, "done", seconds),
    free(id: string): void {
      if (events.get(id)?.state === "running") events.delete(id);
    },
  };
};
