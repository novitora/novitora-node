// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { readInBun } from "./files.js";
import { LastCalls } from "./last-calls.js";
import { runtime, surroundings } from "./runtime.js";

// What `@novitora/sdk` is in a Worker and wherever no other entry fits. A web page gets `page.ts` alone: it never says
// where it runs or how its calls ended, so it does not load the code for that.
runtime.surroundings = () => ` (${surroundings()})`;
runtime.pieces = readInBun;
runtime.calls = () => new LastCalls();

export * from "./page.js";
export { default } from "./page.js";
