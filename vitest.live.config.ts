// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { defineConfig } from "vitest/config";

// Converts real files on the production API: needs NOVITORA_API_KEY. Run with `npm run test:live`.
export default defineConfig({ test: { include: ["test/live/**/*.test.ts"], testTimeout: 180_000 } });
