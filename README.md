# Novitora for Node.js and TypeScript

[![npm](https://img.shields.io/npm/v/@novitora/sdk)](https://www.npmjs.com/package/@novitora/sdk)

The official library for the [Novitora API](https://novitora.com/docs/api): convert, compress, merge, split and edit
documents, images, audio and video from your own code. No dependencies.

## Install

```sh
npm install @novitora/sdk
```

Node.js 22.21 or later. See [Where it runs](#where-it-runs) for the tested runtimes, bundlers and browsers.

## Start

Make a key on your [API keys page](https://novitora.com/account/api-keys) and set it as `NOVITORA_API_KEY`.

```ts
import { fromPath, Novitora, save } from "@novitora/sdk/node";

const novitora = new Novitora(); // reads NOVITORA_API_KEY

const job = await novitora.run("convert", { file: fromPath("invoice.docx"), to: "pdf" });
await save(novitora.download(job), "invoice.pdf");
```

`run()` sends the file, waits until the job ends, and gives you the job. If the connection breaks it repeats the
request, and never makes a second job.

`@novitora/sdk/node` is `@novitora/sdk` with the two functions that need a disk, `fromPath` and `save`. Everywhere but in
Node.js, import from `@novitora/sdk`.

## Every tool

The first value is the tool, the second its fields, with the names from the [docs](https://novitora.com/docs/api). Your
editor knows them all.

```ts
await novitora.run("merge-pdf", { files: [fromPath("cover.pdf"), fromPath("report.pdf")] });
await novitora.run("compress-pdf", { file: "https://novitora.com/samples/offer.pdf" });
await novitora.run("remove-background", { file: fromPath("photo.jpg") });

const { data } = await novitora.run("file-info", { file: fromPath("report.pdf") });
console.log(data?.page_count);
```

A tool that is newer than your version of this library works too, by its name.

### What a file can be

| You give                                    | It means                                                                  |
| ------------------------------------------- | ------------------------------------------------------------------------- |
| `fromPath("invoice.docx")`                  | A file on this machine                                                    |
| `"https://…"`                               | A link. The API fetches it                                                |
| `"file_…"`, `"job_…"`                       | A file or a job you already have                                          |
| A job, or one of its `outputs`              | The result of one tool goes into the next, also before it has ended       |
| `File`, `Blob`, bytes, a `fetch` `Response` | The file itself. Give bytes a name with `new File([bytes], "photo.heic")` |
| `fromStream(stream, { name, size })`        | A file that is still on its way, see [below](#files-of-any-size)          |

Text is never read as a path. So an address that a visitor types can never make your server send one of its own files.

### When a visitor fills in the fields

Take the fields you want out of a visitor's form, one by one, and never hand over the form as it is:

```ts
const convertFor = (novitora: Novitora, form: FormData) =>
  novitora.run("convert", { file: form.get("file") as File, to: String(form.get("to")), max_credits: 5 });
```

`run("convert", Object.fromEntries(form))` would let a stranger set every field. `webhook_url` and `deliver_to` send your
results to an address of theirs, `max_credits` and `expires_in` are your limits, and `reference` is your own note. Text
in `file` can be a link that the API fetches, or the id of a file or a job of your team, also one of another visitor. So
take text only when you mean to, and check that it begins with `https://`.

Several tools for one file? Send it once:

```ts
const film = await novitora.files.upload(fromPath("film.mov"));
await novitora.run("convert", { file: film, to: "mp4" });
await novitora.run("convert", { file: film, to: "mp3" });
```

Files of up to 20 MB in all travel with the job, and `jobs.delete()` deletes them with it. Bigger ones, those beside a
link or an id, and those you upload are sent on their own; `files.delete(id)` deletes such a file before its 24 hours
are over. The job has the id in `inputs`.

## Files of any size

A file from a store, from a visitor or from another program does not have to be saved first. `fromStream` sends it in
parts while it arrives:

```ts
import { fromStream } from "@novitora/sdk";

export async function POST(request: Request) {
  const size = Number(request.headers.get("content-length"));
  const file = fromStream(request.body, { name: "film.mov", size });
  const { id } = await novitora.start("convert", { file, to: "mp4" });
  return Response.json({ id });
}
```

It takes the streams of the web and of Node.js, and everything that gives bytes in a `for await`. The library holds at
most 64 MB of it at a time, and a connection that breaks costs one part, not the whole file.

- **`size`** is the exact number of bytes. When the stream has more or fewer, nothing starts, and the error has both
  numbers. Without `size` the library collects the whole file first, up to 95 MB or up to your `maxInMemory`, and
  refuses more.
- **A stream can be read only once.** Make a new one before you make the same call again. A part that arrives damaged is
  sent again by itself. Should the whole file not match its checksum in the end, you get an error and nothing starts: take
  a new stream and a new `idempotencyKey`.
- **A Cloudflare Worker** has 128 MB of memory, which is enough. One request may make 50 calls on Cloudflare's free plan
  and 10,000 on a paid one, and a stream of 1 GB takes about 45: use `start()` there, because `run()` asks again and
  again until the job is done.

### From a store, and back

Amazon S3, with `@aws-sdk/client-s3` and `@aws-sdk/lib-storage`:

```ts
import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { Upload } from "@aws-sdk/lib-storage";

const s3 = new S3Client();
const film = await s3.send(new GetObjectCommand({ Bucket: "films", Key: "talk.mov" }));
const file = fromStream(film.Body, { name: "talk.mov", size: film.ContentLength });
const job = await novitora.run("convert", { file, to: "mp4" });

const result = await novitora.download(job);
await new Upload({ client: s3, params: { Bucket: "films", Key: result.name, Body: result.stream } }).done();
```

Cloudflare R2, in a Worker:

```ts
const film = await env.FILMS.get("talk.mov");
const file = fromStream(film?.body, { name: "talk.mov", size: film?.size });
const job = await novitora.run("convert", { file, to: "mp4" });

const result = await novitora.download(job);
const { readable, writable } = new FixedLengthStream(result.size ?? 0); // R2 wants to know the length
await Promise.all([result.stream.pipeTo(writable), env.FILMS.put(result.name, readable)]);
```

Google Cloud Storage, with `@google-cloud/storage`:

```ts
import { pipeline } from "node:stream/promises";
import { Storage } from "@google-cloud/storage";

const films = new Storage().bucket("films");
const [{ size }] = await films.file("talk.mov").getMetadata();
const file = fromStream(films.file("talk.mov").createReadStream(), { name: "talk.mov", size: Number(size) });
const job = await novitora.run("convert", { file, to: "mp4" });

const result = await novitora.download(job);
await pipeline(result, films.file(result.name).createWriteStream());
```

Azure Blob Storage, with `@azure/storage-blob`:

```ts
import { Readable } from "node:stream";
import { BlobServiceClient } from "@azure/storage-blob";

const azure = BlobServiceClient.fromConnectionString(process.env.AZURE_STORAGE_CONNECTION_STRING ?? "");
const films = azure.getContainerClient("films");
const film = await films.getBlobClient("talk.mov").download();
const file = fromStream(film.readableStreamBody, { name: "talk.mov", size: film.contentLength });
const job = await novitora.run("convert", { file, to: "mp4" });

const result = await novitora.download(job);
await films.getBlockBlobClient(result.name).uploadStream(Readable.from(result, { objectMode: false }));
```

Can your store make a link that opens the file? Then give that link as `file`, and nothing goes through your program.
The result can go straight into your store too: [Your own storage](https://novitora.com/docs/api/your-storage).

## Wait, or don't

```ts
import { hasEnded } from "@novitora/sdk";

// Up to a minute. Then you get the job as it is, and wait() goes on.
let job = await novitora.run("convert", { file: fromPath("film.mov"), to: "mp4" }, { maxWait: 60_000 });
if (!hasEnded(job)) job = await novitora.wait(job);

// Not at all. Wait later, also in another program: the id is enough.
const { id } = await novitora.start("convert", { file: fromPath("film.mov"), to: "mp4" });
await novitora.wait(id);
```

`maxTotal` is another limit, for all of the call:

- `maxWait` limits only the waiting. Then you get the job as it is, and nothing is lost.
- `maxTotal` limits sending, repeats and waiting together, and in `download()` and `save()` the fetching. Then you get an
  `APITimeoutError`, with the `job` if there is one, and with the `idempotencyKey`.
- Both are in milliseconds and can stand together. A `signal` ends a call at any moment.

A job can succeed and still have something to say, such as "a font was replaced". `failOnWarnings` makes that an error,
for every warning (`true`) or for those that you name:

```ts
import { JobWarningError } from "@novitora/sdk";

try {
  await novitora.run(
    "convert",
    { file: fromPath("invoice.docx"), to: "pdf" },
    { maxTotal: 600_000, failOnWarnings: ["font_replaced", "left_out"] },
  );
} catch (error) {
  if (!(error instanceof JobWarningError)) throw error;
  console.log(error.message); // the job is on the error, and its result can be fetched
}
```

## Save the result

```ts
await save(novitora.download(job), "out/"); // a folder, made when it is missing: the file keeps its name
const bytes = await (await novitora.download(job)).bytes();
for await (const file of novitora.jobs.outputs(job.id)) await save(novitora.download(file), "out/");
```

A job with several files gives a ZIP, and the loop gives them one by one: `job.outputs` has only the first 100. A
download that breaks goes on where it stopped. Standalone uploads (`files.upload()`, batch files, and files and streams over
20 MB in `run()`) and single-file downloads are checked against their SHA-256 checksum and tried again when bytes arrive
damaged. Results are deleted after 24 hours, or as soon as you have them:

```ts
await save(novitora.download(job), "out/", { thenDelete: true });
```

When the file is whole and on your disk, the job is deleted from our servers, and with it what the library sent for it.
A file that you uploaded or named by its id stays. When the job has a file that you did not save, such as the text that
`ocr-pdf` gives beside the PDF, only what you saved is deleted, and a line on the console says so.

## Many files at once

A batch runs one tool on up to 1,000 files. You wait once, and get one ZIP:

```ts
import { readdir } from "node:fs/promises";

const names = await readdir("scans");
const files = names.map((name) => fromPath(`scans/${name}`));
const batch = await novitora.batches.run("compress-pdf", { files });

console.log(`${batch.counts.succeeded} of ${batch.counts.total} files are done`);
for (const { batch_index, error } of batch.failures ?? []) console.log(names[batch_index], error.message);
if (batch.counts.succeeded > 0) await save(novitora.download(batch), "scans.zip");
```

`files` takes everything that `file` takes in `run()`. A file that fails is no error: it costs nothing, and the others go
on. `failures` has the first 100, and `jobs.list({ batch_id, status: "failed" })` all of them. An error means that the
batch did not start, or that nobody can tell.

Give `jobs` when the files need options of their own, or when a job takes several files. Each entry is what `run()` takes:

```ts
await novitora.batches.run("convert", {
  jobs: [
    { file: fromPath("invoice.docx"), to: "pdf" },
    { file: fromPath("photo.jpg"), to: "png", width: 800 },
  ],
});
```

Files on your machine are sent first, four at a time. The API takes 300 a minute, so 1,000 files need more than three
minutes; the library waits for that by itself. They stay for 24 hours, or until `files.delete()`.

A big batch can take hours. So start it, and wait later or in another program. Each result is there as soon as its own
job has ended:

```ts
const { id: batchId } = await novitora.batches.start("compress-pdf", {
  files: [fromPath("cover.pdf"), fromPath("report.pdf")],
});
await novitora.batches.wait(batchId, { onUpdate: ({ counts }) => console.log(counts.succeeded) });

for await (const job of novitora.jobs.list({ batch_id: batchId, status: "succeeded" }))
  await save(novitora.download(job), `out/${job.batch_index}/`);
```

That loop is also the way when there is no ZIP: after a cancel, or for more than 5,000 files or 10 GB (500 files or 1 GB
before you buy credits). `batches.list()`, `batches.get(id)`, `batches.cancel(id)` and `batches.delete(id)` do the rest.

## Never pay twice

Each call of `run()` has a repeat key of its own, which covers the repeats inside that call. If your whole program may
run twice, give a key that names the work:

```ts
await novitora.run("convert", { file: fromPath("invoice.docx"), to: "pdf" }, { idempotencyKey: "order-1042" });
```

The same key with the same file and fields gives the same job, for at least 24 hours. It works the same way for a batch,
and then no file is kept or paid a second time.

When the connection stays broken, or something on our side does, nobody can tell whether the job was started. The error
has the key, so you can make the same call again later:

```ts
import { APIConnectionError, ServerError } from "@novitora/sdk";

const input = { file: fromPath("invoice.docx"), to: "pdf" };
try {
  await novitora.run("convert", input);
} catch (error) {
  if (!(error instanceof APIConnectionError || error instanceof ServerError)) throw error;
  // With a job on it, the work has begun, so wait on. Without one, the key keeps it from being done twice.
  if (error.job) await novitora.wait(error.job);
  else await novitora.run("convert", input, { idempotencyKey: error.idempotencyKey });
}
```

For `batches.run()` it is `error.batch` and `batches.wait(error.batch)`.

## Webhooks

```ts
// app/novitora/route.ts in Next.js
import { webhookHandler } from "@novitora/sdk/webhooks";

export const POST = webhookHandler({
  "job.succeeded": (job) => console.log(job.id, job.download_url),
  "job.failed": (job) => console.log(job.id, job.error?.message),
});
```

It reads `NOVITORA_WEBHOOK_SECRET`, checks the signature and skips an event it had before. When your function throws, we
send the event again. We wait 15 seconds for the answer, so put long work into a queue.

Works the same in SvelteKit, Astro, Hono, Cloudflare Workers, Deno and Bun. For Express, Fastify and `http`, take
`nodeWebhookHandler`.

<details>
<summary>Express</summary>

```js
import { nodeWebhookHandler } from "@novitora/sdk/webhooks";
import express from "express";

const app = express();
app.post("/novitora", nodeWebhookHandler({ "job.succeeded": (job) => console.log(job.id, job.download_url) }));
app.use(express.json()); // below it: a signature needs the body as it arrived
app.listen(3000);
```

</details>
<details>
<summary>Fastify</summary>

```js
import { nodeWebhookHandler } from "@novitora/sdk/webhooks";
import Fastify from "fastify";

const app = Fastify();
app.register(async (hooks) => {
  // A signature needs the body as it arrived. This holds for the routes in here only.
  hooks.addContentTypeParser("application/json", { parseAs: "buffer" }, (request, body, done) => done(null, body));
  hooks.post("/novitora", nodeWebhookHandler({ "job.succeeded": (job) => console.log(job.id, job.download_url) }));
});
await app.listen({ port: 3000 });
```

</details>
<details>
<summary>Several servers, or Cloudflare Workers</summary>

A server remembers for itself which events it had. Several need a place that they share, here Redis:

```js
const store = {
  take: async (id, seconds) =>
    (await redis.set(`novitora:${id}`, "running", { NX: true, EX: seconds })) ? "new" : redis.get(`novitora:${id}`),
  done: (id, seconds) => redis.set(`novitora:${id}`, "done", { EX: seconds }),
  free: (id) => redis.del(`novitora:${id}`),
};
export const POST = webhookHandler(handlers, { store });
```

An event has the same id at each address of yours, so give every address names of its own.

</details>
<details>
<summary>The secret, batches and doing it yourself</summary>

- **The secret:** `novitora.webhooks.create({ url, events })` makes a webhook for all your jobs and shows its `secret`
  once. To hear about a single job, name an address in its `webhook_url`: those calls are signed with another secret,
  the one in `novitora.jobs.webhookSecret()`.
- **A new secret:** give both while you change it, `{ secret: [newOne, oldOne] }`, or put both into
  `NOVITORA_WEBHOOK_SECRET` with a space between them.
- **No secret to keep:** give `publicKeys: (await novitora.webhooks.publicKeys()).public_keys`, and as `endpointId` the
  webhook's `id`, or for a job's own `webhook_url` the `webhook_endpoint_id` of `novitora.account.get()`.
- **A batch** calls its `webhook_url` once, at its end: `"batch.finished": (batch) => …`.
- **What goes wrong** is written to `console.error`, or goes to your `onError`.
- **Only the check:** `await verifyWebhook(await request.text(), request.headers, { secret })` gives the event, or throws
  a `WebhookVerificationError`. Skip an `id` you have had.

</details>

## Everything else

```ts
// `for await` goes through all of them, `await` gives the first page.
for await (const job of novitora.jobs.list({ status: "failed" })) console.log(job.id, job.error?.message);

await novitora.jobs.cancel(id);
await novitora.jobs.delete(id); // the job, its results and the files that came with it
await novitora.tools.get("convert", { from_format: "docx", to: "pdf" }); // options and price
await novitora.account.get(); // credits and limits
```

Also `files`, `fonts`, `formats`, `webhooks`, `deliveries` and `passes`. `novitora.request("GET", "/v1/…")` makes any other call.

## In a web page

Never put an API key into a page. Make a pass on your server and give the page its `token`:

```ts
const { token } = await novitora.passes.create({ tools: ["convert"], max_credits: 5 }); // on your server
const visitor = new Novitora({ apiKey: token }); // in the page
```

## Errors

All of them are a `NovitoraError`.

| Error                                   | When                                                                         |
| --------------------------------------- | ---------------------------------------------------------------------------- |
| `JobFailedError`                        | The job failed or was canceled. `job` and `code` say more. It cost nothing   |
| `JobWarningError`                       | It succeeded, with a warning that `failOnWarnings` names. `job`, `warnings`  |
| `InvalidRequestError`                   | 400, 413, 415, 422: `param` names the field                                  |
| `AuthenticationError`                   | 401: the key is wrong or over                                                |
| `PaymentRequiredError`                  | 402: no credits, or a cap is reached                                         |
| `PermissionDeniedError`                 | 403: this key may not do that                                                |
| `NotFoundError`, `ConflictError`        | 404, 409                                                                     |
| `RateLimitError`                        | 429: `retryAfter` says in how many seconds to come back                      |
| `ServerError`                           | 5xx: our fault. `job` or `idempotencyKey` lead on, see above                 |
| `APIError`                              | Any other, such as 410: we had to take the tool away                         |
| `APIConnectionError`, `APITimeoutError` | No answer. `job` or `idempotencyKey` lead on, see above                      |
| `NovitoraError` itself                  | A slip, or a file here: `code` is the system's word for it, such as `ENOENT` |

Each `APIError` has `message`, `status`, `code`, `param`, `retryable`, `docsUrl` and `requestId`. New codes can appear.

## Settings

```ts
new Novitora({
  apiKey: process.env.MY_KEY, // or a function that gives one
  baseURL: "https://gateway.example.com/novitora", // or NOVITORA_BASE_URL
  timeout: 60_000, // one request, in milliseconds
  retries: false, // never send anything twice
  telemetry: false, // see below
});
```

A request is tried three times at most: after a lost connection, a 5xx or a 429. A pause of more than a minute goes to
you. What a batch sends waits as long as the API says that the minute is full, for five minutes at most. Waiting for a
job or a batch goes on through a break of five minutes, or for as long as `maxWait` says. In Node.js the library
uses `HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY` and the certificates of the system. A `baseURL` with `http://` sends the key
and the files unencrypted: that is for a test, or for your own network.

## See what it does

```ts
const novitora = new Novitora({ onEvent: (event) => console.log(event) });
```

`onEvent` gets a small object for each thing that happens:

| `type`     | When                                                                                        |
| ---------- | ------------------------------------------------------------------------------------------- |
| `run`      | `run()` or `batches.run()` begins or ends: `tool`, `state`, `ms`                            |
| `call`     | A request has ended, with all its tries: `call`, `status`, `attempts`, `ms`, `request_id`   |
| `retry`    | A try went wrong and another one follows: `reason`, `wait_ms`                               |
| `progress` | A file of more than 20 MB is on its way to us, or a result on its way to you: `bytes`, `of` |
| `job`      | A job or a batch has another `status`                                                       |

All events of one `run()` have the same number in `run`. None has your key, a link, a file name, the value of an option
or your `reference`. They stay in your program: the library sends none of them to us, and what its requests say stands
below, in "What a request tells us". New types and new fields can come, so let through what you do not know. When your function throws, the work goes on. The library waits until it returns, so keep it short, but not for a
promise it gives.

A web page or a Worker needs one more line, so that all others stay small:

```ts
import "@novitora/sdk/events";
```

`NOVITORA_LOG=debug` in the environment writes the same as lines to the standard error output, without a change in your
code (Node.js, Bun and Deno).

For OpenTelemetry install `@opentelemetry/api`. A `run()` becomes a span, with one for each request below it, and below
that one for each try:

```ts
import { openTelemetry } from "@novitora/sdk/otel";

const traced = new Novitora({ onEvent: openTelemetry() });
```

Writing to us about an error? `JSON.stringify(errorReport(error))` has what we need to look for it (the version, the
request, its id, how many tries), and nothing secret either.

## What a request tells us

The library calls Novitora only when your program does. With a request it says:

- **Who asks:** the library and its version, the version of Node.js, the system and the processor, as in
  `User-Agent: novitora-node/1.12.0 (Node.js/24.4.0; linux x64)`, and from the second try on which one it is, in
  `Novitora-Attempt`.
- **How your calls before it ended:** for a start, an upload, a wait or a download, and for any other call without an
  answer, whether it went well, was refused, ran out of time, broke off, came damaged or was stopped, after how many
  milliseconds, and the id of our answer. It stands in one header:
  `Novitora-Last-Call: start;end=ok;ms=412;id=req_5tK2vN8qLwYb, download;end=broken;ms=5310`.

So we see when a version of the library fails for its users, also where the request did not reach us. No file name,
address, text or key is in it. It goes to the API alone, not to the addresses of uploads and results, and a web page
sends none of it. `telemetry: false` switches the second part off.

## Where it runs

<!-- places -->

Tested as it is published, on:

- Node.js 22.21, 24 and 26 on Linux, macOS and Windows, and 24 and 26 on Alpine Linux
- Bun, Deno, Cloudflare Workers and Supabase Edge Functions
- web pages in Chrome, Firefox and Safari's engine, WebKit
- pages made by esbuild, webpack, Vite, Rollup and Parcel
- Jest with jsdom when it has a `fetch`

<!-- /places -->

## Support

Questions and bugs: [GitHub issues](https://github.com/novitora/novitora-node/issues) or the
[help page](https://novitora.com/docs/api/help). Security reports: see [SECURITY.md](SECURITY.md).

How we test, release and support our packages: [how we test](https://novitora.com/docs/api/how-we-test).

## License

[MIT](LICENSE) — see [NOTICE](NOTICE) for ownership and licence boundary details.

Official Novitora client by Uptraff Ltd (MIT-licensed client software and documentation; Novitora API, service, and brand remain proprietary to Uptraff Ltd - https://novitora.com/terms).
