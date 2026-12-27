// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { NovitoraError } from "./errors.js";

/**
 * Refuses a name that does not exist. Without types nobody would notice a slip: `baseUrl` would send the files of a test
 * to the real API, and `idempotency_key` would start a second job.
 */
export const checkNames = (options: object, known: object): void => {
  const unknown = Object.entries(options).filter(([name, value]) => value !== undefined && !Object.hasOwn(known, name));
  if (unknown.length > 0) {
    throw new NovitoraError(`There is no option called ${unknown.map(([name]) => name).join(", ")}.`);
  }
};
