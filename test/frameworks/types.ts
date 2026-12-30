// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
// Compiled by check.mjs, never run: the handlers fit each framework's own types, without the library knowing them.

import { createServer } from "node:http";
import type { Batch, Job } from "@novitora/sdk";
import { nodeWebhookHandler, type WebhookHandlers, type WebhookStore, webhookHandler } from "@novitora/sdk/webhooks";
import type { RequestHandler } from "@sveltejs/kit";
import type { APIRoute } from "astro";
import express from "express";
import Fastify from "fastify";
import { Hono } from "hono";
import type { NextApiHandler } from "next";
import type { NextRequest } from "next/server";

const handlers: WebhookHandlers = {
  "job.succeeded": async (job, event) => console.log(job.download_url satisfies Job["download_url"], event.type),
  "batch.finished": (batch) => console.log(batch.counts.succeeded satisfies Batch["counts"]["succeeded"]),
  // @ts-expect-error a slip is seen
  "job.suceeded": () => {},
};
const web = webhookHandler(handlers);
export const next: (request: NextRequest) => Promise<Response> = web;
export const kit: RequestHandler = web;
export const astro: APIRoute = web;
new Hono().post("/novitora", web);

const node = nodeWebhookHandler(handlers);
express().post("/novitora", node);
Fastify().post("/novitora", node);
createServer(node);
export const pages: NextApiHandler = node;

declare const redis: {
  set(key: string, value: string, options: { NX?: true; EX: number }): Promise<string | null>;
  get(key: string): Promise<string | null>;
  del(key: string): Promise<number>;
};
export const store: WebhookStore = {
  take: async (id, seconds) => ((await redis.set(id, "running", { NX: true, EX: seconds })) ? "new" : redis.get(id)),
  done: (id, seconds) => redis.set(id, "done", { EX: seconds }),
  free: (id) => redis.del(id),
};
