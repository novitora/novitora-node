// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { defineConfig } from "vitest/config";

// On a busy machine a test that starts servers or programs takes a while. What is in `live` reaches the real API.
const test = { include: ["test/**/*.test.ts"], exclude: ["test/live/**", "test/frameworks/**"], testTimeout: 60_000 };

// Everything runs twice: once as it is, and once with every event told to a function that throws.
export default defineConfig({
  test: {
    projects: [
      { test: { ...test, name: "quiet" } },
      {
        test: {
          ...test,
          name: "told",
          exclude: [...test.exclude, "test/events.test.ts"],
          setupFiles: ["./test/everything-on.ts"],
        },
      },
    ],
  },
});
