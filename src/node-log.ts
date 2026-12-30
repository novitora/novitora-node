// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { type NovitoraEvent, openEvents } from "./events.js";
import { env, type runtime } from "./runtime.js";

const print = ({ type, run, ...fields }: NovitoraEvent): void => {
  const facts = Object.entries(fields).map(([name, value]) => `${name}=${/ /.test(`${value}`) ? `"${value}"` : value}`);
  // The error output, because many programs give their result on the other one.
  console.error([new Date().toISOString(), "novitora", `run=${run}`, type, ...facts].join(" "));
};

/** `NOVITORA_LOG=debug` writes every event as a line. A web page has no environment, so this is not a part of it. */
export const nodeEvents: NonNullable<typeof runtime.events> = (onEvent) =>
  openEvents(env("NOVITORA_LOG")?.toLowerCase() === "debug" ? print : undefined, onEvent);
