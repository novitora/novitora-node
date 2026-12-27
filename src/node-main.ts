// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { nodeFetch } from "./node-fetch.js";
import { runtime } from "./runtime.js";

// What `@novitora/sdk` is in Node.js: the same names as everywhere, over the system's proxy and certificates.
runtime.fetch = nodeFetch;

export * from "./index.js";
export { default } from "./index.js";
