# Novitora Node.js library

[![npm](https://img.shields.io/npm/v/@novitora/sdk)](https://www.npmjs.com/package/@novitora/sdk)

The official Node.js and TypeScript library for the [Novitora API](https://novitora.com/docs/api). Use it to convert
files between formats from your own code: documents, images, audio, video, ebooks and more.

## Install

```sh
npm install @novitora/sdk
```

It needs Node.js 22.12 or later, and works with ES modules, CommonJS and TypeScript.

## Usage

Create an API key on your [Novitora API keys page](https://novitora.com/account/api-keys) and set it as `NOVITORA_API_KEY`.

```ts
import Novitora from "@novitora/sdk";

const novitora = new Novitora(); // reads NOVITORA_API_KEY

const result = await novitora.convert({ file: "report.docx", to: "pdf" });
await result.saveTo("report.pdf");
```

`file` can be a path, a `File` or `Blob`, a `Buffer` or `Uint8Array`, or a `fetch` `Response`. The source format comes
from the file name's extension; pass `from` when there is none:

```ts
const result = await novitora.convert({ file: bytes, filename: "photo", from: "heic", to: "jpg" });
const jpg = await result.bytes();
```

`convert()` waits until the file is ready, so you get the result back even when a conversion runs longer than one
HTTP request. The result keeps the API's answer:

```ts
result.fileId; // "f4c1..."
result.fileName; // "report.pdf"
result.downloadLink; // a link to the converted file; it expires, so save the file
```

### Conversion options

Some conversions take options, such as a width for images or a bitrate for audio. Ask the API which ones a pair
accepts:

```ts
const { conversions } = await novitora.formats.list();
console.log(conversions.find((c) => c.source === "png" && c.target === "webp")?.options);

await novitora.convert({ file: "photo.png", to: "webp", options: { resizeWidth: 1200, stripMetadata: true } });
```

`formats.list()` needs no API key.

### Long conversions

By default `convert()` waits up to 30 minutes. Change that with `wait`, or return as soon as the API has accepted the
file and pick the job up later:

```ts
const job = await novitora.convert({ file: "lecture.mp4", to: "mp3", wait: false });
if (job.status === "processing") {
  // ... later, perhaps in another process
  const result = await novitora.jobs.wait(job.fileId, { maxWait: 60 * 60 * 1000 });
  await result.saveTo("lecture.mp3");
}
```

`jobs.retrieve(fileId)` reads a job's status once, and `jobs.deleteFiles(fileId)` deletes the uploaded and converted
files as soon as you have what you need.

### Signed URLs

A signed URL lets a script, an agent or another service run one kind of conversion without seeing your API key. Make it on
your server:

```ts
const { url, expires } = await novitora.sign({ from: "png", to: "webp", expiresIn: 600 });
```

and use it anywhere, with no key:

```ts
const client = new Novitora({ apiKey: null });
const result = await client.convert({ file: "photo.png", signedUrl: url });
```

### Files at an address

Pass `fileUrl` instead of `file` and the API fetches the file itself, so it never passes through your server. The
source format comes from the address's extension; pass `from` when it has none:

```ts
await novitora.convert({ fileUrl: "https://example.com/reports/q3.docx", to: "pdf" });
await novitora.convert({ fileUrl: "https://example.com/download?id=42", from: "docx", to: "pdf" });
```

When the API cannot fetch it, you get a `FileImportError` whose `reason` says why: `URL_REFUSED` (not a public
address), `URL_UNREACHABLE`, `URL_HTTP_ERROR`, `URL_WRONG_TYPE`, `URL_TIMEOUT`, `URL_TOO_MANY_REDIRECTS`, `URL_EMPTY`,
`URL_DRIVE_CONFIRMATION`, `URL_TOO_LARGE` or `IMPORT_FAILED`.

### Other operations

Merging PDFs, splitting one, OCR, compressing a PDF or an image and turning images into a PDF are operations. List
them and their options, then run one:

```ts
const operations = await novitora.operations.list(); // needs no API key

const merged = await novitora.operations.run({ name: "merge", files: ["cover.pdf", "report.pdf"] });
await merged.saveTo("merged.pdf");

const text = await novitora.operations.run({ name: "ocr", file: "scan.png", options: { language: "deu" } });
```

`run()` waits like `convert()`, takes the same `wait` option, and throws the same errors.

### Webhooks

Instead of waiting, the API can POST to your server when a job ends. Give one job its own address:

```ts
await novitora.convert({
  file: "lecture.mp4",
  to: "mp3",
  wait: false,
  webhookUrl: "https://example.com/hooks/novitora",
  webhookSecret: process.env.NOVITORA_WEBHOOK_SECRET, // 16 to 256 characters of your choice
});
```

or register an endpoint that gets every job of the key (at most 5 a key):

```ts
const endpoint = await novitora.webhooks.create({ url: "https://example.com/hooks/novitora" });
endpoint.secret; // "whsec_...": shown only now, so store it

await novitora.webhooks.list();
await novitora.webhooks.deliveries({ limit: 20 }); // what each endpoint answered
await novitora.webhooks.delete(endpoint.id);
```

Endpoint deliveries always carry an `X-Novitora-Signature` header; per-job `webhookUrl` deliveries carry it when you pass
`webhookSecret`. Check it with `verifyWebhook()` against the raw body, before parsing it, and answer 400 when it throws:

```ts
import { verifyWebhook, WebhookVerificationError } from "@novitora/sdk";

app.post("/hooks/novitora", express.raw({ type: "application/json" }), async (req, res, next) => {
  try {
    const event = await verifyWebhook(req.body, req.get("x-novitora-signature"), process.env.NOVITORA_WEBHOOK_SECRET!);
    if (event.type === "job.completed") console.log(event.data.fileId, event.data.downloadLink);
    if (event.type === "job.failed") console.log(event.data.fileId, event.data.reason);
    res.sendStatus(200);
  } catch (error) {
    if (error instanceof WebhookVerificationError) res.sendStatus(400);
    else next(error); // Express 4 does not catch a rejected async handler
  }
});
```

It refuses a signature older or newer than 5 minutes. A delivery can arrive more than once, so skip an event `id` you
have already handled.

### Credits

Read the credits left in the API wallet for your key's account:

```ts
import Novitora, { NotFoundError } from "@novitora/sdk";

const novitora = new Novitora();

try {
  const { balance, topUpUrl } = await novitora.credits.retrieve();
  console.log(`Credits left: ${balance} (top up at ${topUpUrl})`);
} catch (error) {
  if (error instanceof NotFoundError) {
    console.log("This key has no API wallet, or the API wallet is not enabled.");
  } else {
    throw error;
  }
}
```

`credits.retrieve()` requires an API key (signed URLs cannot read the wallet) and throws `NotFoundError` (404) when the
API wallet is switched off or the key has no API wallet.

## Errors

Every error the library throws extends `NovitoraError`. When the API answers with an error status you get an
`APIError` subclass that names it:

```ts
import Novitora, { APIError, ConversionFailedError, PaymentRequiredError, RateLimitError } from "@novitora/sdk";

try {
  await novitora.convert({ file: "scan.pdf", to: "docx" });
} catch (error) {
  if (error instanceof ConversionFailedError) {
    console.error("The file could not be converted:", error.message, error.reason);
  } else if (error instanceof PaymentRequiredError) {
    console.error("Payment required:", error.reason ?? error.code ?? error.message);
  } else if (error instanceof RateLimitError) {
    console.error("Slow down");
  } else if (error instanceof APIError) {
    console.error(error.status, error.message, "request", error.requestId);
  } else {
    throw error;
  }
}
```

| Status    | Error                                             |
| --------- | ------------------------------------------------- |
| 400       | `BadRequestError`                                 |
| 401       | `AuthenticationError`                             |
| 402       | `PaymentRequiredError`                            |
| 403       | `PermissionDeniedError`                           |
| 404       | `NotFoundError`                                   |
| 409       | `ConflictError`                                   |
| 413       | `PayloadTooLargeError`                            |
| 415       | `UnsupportedMediaTypeError`                       |
| 422       | `UnprocessableEntityError`                        |
| 429       | `RateLimitError`                                  |
| 5xx       | `InternalServerError`                             |
| no answer | `APIConnectionError`, `APIConnectionTimeoutError` |

A conversion the API ran but could not finish throws `ConversionFailedError`, and a job that is still running when
`maxWait` runs out throws `JobTimeoutError` with its `fileId`, so you can wait again. A file the API could not fetch
from `fileUrl` throws `FileImportError` (400, 413 or 500) instead of the status's own class. Every `APIError` has the
API's `reason` code when it sent one. Quote `requestId` when you ask us about a failed request.

## Retries and timeouts

Requests that are safe to repeat (reading a job, listing formats, reading credits, deleting files) are retried twice on connection
errors and on 408, 429 and 5xx answers other than 501, with a short exponential backoff that honours `Retry-After` up to 60 seconds.
Starting a conversion or an operation is retried only when the API refused it before starting (429 and 503), so a
file is never converted twice. That covers `TOO_MANY_JOBS_IN_FLIGHT`, the 429 the API sends while the key already has
as many jobs running as it may: the library waits the `Retry-After` it gives, and once the retries run out the
`RateLimitError`'s `limit` says which cap was reached. Each HTTP request may take 5 minutes.

```ts
const novitora = new Novitora({ maxRetries: 4, timeout: 60_000 });
await novitora.convert({ file: "big.pdf", to: "docx" }, { maxRetries: 0, signal: AbortSignal.timeout(120_000) });
```

## Configuration

| Option           | Default                                              |                                                  |
| ---------------- | ---------------------------------------------------- | ------------------------------------------------ |
| `apiKey`         | `NOVITORA_API_KEY`                                   | `null` for signed URLs and `formats.list()` only |
| `baseURL`        | `NOVITORA_BASE_URL`, then `https://api.novitora.com` |                                                  |
| `timeout`        | 300000                                               | milliseconds per HTTP request                    |
| `maxRetries`     | 2                                                    |                                                  |
| `fetch`          | global `fetch`                                       | for tests or a custom agent                      |
| `defaultHeaders` |                                                      | sent with every request                          |

The library refuses to run in a browser with an API key, because anyone who opens the page could read it. Call the
API from your server, a script or an agent instead; a signed URL is for server-side or CLI callers too (CORS keeps a
browser page from reading the response).

## Versioning

The package follows semantic versioning. Its major version follows the API's (`/v1`), and `API_SPEC_VERSION` says
which build of the API's OpenAPI document the types come from. The command-line tool is
[`novitora`](https://www.npmjs.com/package/novitora) and the Python library is
[`novitora` on PyPI](https://pypi.org/project/novitora/).

## Support

Questions and bugs: [GitHub issues](https://github.com/novitora/novitora-node/issues) or api@novitora.com.
Security reports: see [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
