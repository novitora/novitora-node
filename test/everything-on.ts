// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { afterAll, expect } from "vitest";
import "../src/node.js";
import type { NovitoraEvent } from "../src/index.js";
import { nodeEvents } from "../src/node-log.js";
import { openTelemetry } from "../src/otel.js";
import { runtime } from "../src/runtime.js";

// Loaded before each test file of the second round, see `vitest.config.ts`: with the log on, OpenTelemetry behind it and
// a function that throws each time, every test has to end as it does without them. And nothing secret may come out.
const said: string[] = [];
process.env.NOVITORA_LOG = "debug";
console.error = (line: unknown) => void said.push(String(line));

const hand = openTelemetry();
const tellAndThrow = (event: NovitoraEvent): never => {
  hand(event);
  said.push(JSON.stringify(event));
  // The one warning about this is not what a test looks at. It comes a few microtasks later, and others can come by then.
  const { warn } = console;
  console.warn = (...words: unknown[]) => {
    if (!String(words[0]).includes("onEvent")) warn(...words);
  };
  Promise.resolve()
    .then(() => {})
    .then(() => {})
    .then(() => {
      console.warn = warn;
    });
  throw new Error("thrown on purpose");
};
runtime.events = () => nodeEvents(tellAndThrow);

afterAll(() => {
  for (const line of said) {
    // Only a time and a host have a dot. A link or a file name has one as well.
    const rest = line.replace(/^\d{4}-\S+Z /, "").replace(/\bhost=\S+|"host":"[^"]+"/, "");
    expect(rest).toMatch(/^[\w {}"=/:,-]+$/);
    expect(rest).not.toMatch(/nvt_|whsec_/i);
  }
});
