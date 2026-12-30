// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { defineConfig } from "vitest/config";

// On a busy machine a test that starts servers or programs takes a while.
export default defineConfig({
  test: { include: ["test/**/*.test.ts"], exclude: ["test/live/**", "test/frameworks/**"], testTimeout: 60_000 },
});
