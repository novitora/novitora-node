// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { nodeReason, sendWithNode } from "./node-fetch.js";
import { nodeHasher } from "./node-hash.js";
import { nodeEvents } from "./node-log.js";
import { runtime } from "./runtime.js";
import { remember } from "./then-delete.js";

// What `@novitora/sdk` is in Node.js: the same names as everywhere, over the system's proxy and certificates.
sendWithNode();
runtime.events = nodeEvents;
runtime.hasher = nodeHasher;
runtime.remember = remember;
runtime.reason = nodeReason;

export * from "./index.js";
export { default } from "./index.js";
