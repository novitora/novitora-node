// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
// Texts and names that come from outside: from the API, from what stands between, or from whoever named a file.

/** What a terminal or a log takes for a command, and what turns the direction of reading. */
const UNSEEN = /[\p{Cc}\p{Zl}\p{Zp}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;
const LONGEST_TEXT = 2000;
/** What a file system takes. */
const LONGEST_NAME = 255;

/** A text for a message: one line, and not a whole page. */
export const oneLine = (text: string): string =>
  (text.length > LONGEST_TEXT ? `${text.slice(0, LONGEST_TEXT)}…` : text).replace(UNSEEN, " ");

/** The same for something that may be no text at all. */
export const textIn = (value: unknown): string | undefined => (typeof value === "string" ? oneLine(value) : undefined);

const bytesOf = (text: string): number => new TextEncoder().encode(text).length;

/** Names that Windows keeps for devices, whatever their ending. */
const DEVICE = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])\s*(\.|$)/i;
const noDevice = (name: string): string => (DEVICE.test(name) ? `_${name}` : name);

/**
 * A plain file name, the same on every system: no folder, nothing that a system refuses or reads as something else, no
 * hidden file, and no longer than a disk takes. The API's own names are like that already.
 */
export const safeName = (given: string, unnamed: string): string => {
  const last = given.length > 4000 ? "" : (given.split(/[\\/]/).pop() ?? "");
  const plain = last
    .replace(UNSEEN, "")
    .replace(/\p{Cs}/gu, "\ufffd")
    .replace(/[<>:"|?*]/g, "_")
    .replace(/^\s+|[\s.]+$/g, "")
    .replace(/^\.+/, "_");
  const name = noDevice(plain);
  if (bytesOf(name) <= LONGEST_NAME) return name || unnamed;
  const ending = name.match(/\.[^.\s]{1,20}$/)?.[0] ?? "";
  let room = LONGEST_NAME - bytesOf(ending);
  let stem = "";
  for (const letter of name.slice(0, name.length - ending.length)) {
    room -= bytesOf(letter);
    if (room < 0) break;
    stem += letter;
  }
  return noDevice(stem.replace(/[\s.]+$/, "") + ending);
};
