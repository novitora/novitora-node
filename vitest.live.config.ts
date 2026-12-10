import { defineConfig } from "vitest/config";

// Converts real files on the production API: needs NOVITORA_API_KEY. Run with `npm run test:live`.
export default defineConfig({ test: { include: ["test/live/**/*.test.ts"], testTimeout: 180_000 } });
