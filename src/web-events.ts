// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { openEvents } from "./events.js";
import { runtime } from "./runtime.js";

// What `onEvent` needs in a web page or a Worker: `import "@novitora/sdk/events"`. So a page that does not want to know
// does not load it, and nothing is fetched later: some bundlers cannot make one file of that. Node.js, Bun and Deno have
// it at hand already, and with a log.
runtime.events ??= openEvents;

export type { CallEvent, JobEvent, NovitoraEvent, ProgressEvent, RetryEvent, RunEvent } from "./events.js";
