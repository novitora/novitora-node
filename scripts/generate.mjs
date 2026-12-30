#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
// Usage:
//   node scripts/generate.mjs            regenerate src/generated/ from openapi/openapi.json
//   node scripts/generate.mjs --fetch    download the live spec into openapi/openapi.json first
//   node scripts/generate.mjs --check    fail if src/generated/ is not what openapi/openapi.json produces
//   node scripts/generate.mjs --live     fail if openapi/openapi.json differs from the live spec
//
// From the Novitora API's OpenAPI document and the table of public names (names.json) it writes:
//   src/generated/openapi.ts       the types of everything the API takes and answers (openapi-typescript)
//   src/generated/tools.ts         what each tool and a batch of it take, and which facts it gives, by the tool's name
//   src/generated/resources.ts     one method for each call in names.json
//   src/generated/spec-version.ts  the version of the document
// Nothing there is edited by hand. A call that is missing in names.json stops the generator, so a new call never
// gets a public name by accident.
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import openapiTS, { astToString } from "openapi-typescript";
import ts from "typescript";

const SPEC_URL = process.env.NOVITORA_SPEC_URL ?? "https://api.novitora.com/v1/openapi.json";
const root = new URL("../", import.meta.url);
const specPath = fileURLToPath(new URL("openapi/openapi.json", root));
const noticeManifestPath = fileURLToPath(new URL("notices/ownership-notice.json", root));
const namesPath = fileURLToPath(new URL("names.json", root));
const generated = (name) => fileURLToPath(new URL(`src/generated/${name}`, root));

const args = new Set(process.argv.slice(2));

const fail = (message) => {
  console.error(`generate: ${message}`);
  process.exit(1);
};

const fetchSpec = async () => {
  const response = await fetch(SPEC_URL, { headers: { accept: "application/json" } });
  if (!response.ok) fail(`GET ${SPEC_URL} answered ${response.status}`);
  const spec = await response.json();
  if (!spec?.openapi || !spec?.paths) fail(`${SPEC_URL} did not return an OpenAPI document`);
  return `${JSON.stringify(spec, null, 2)}\n`;
};

const pascal = (name) => name.replace(/(^|-)([a-z0-9])/g, (_, __, letter) => letter.toUpperCase());
const refName = (schema) => schema?.$ref?.split("/").pop();
const comment = (text, indent = "") => {
  const clean = String(text ?? "")
    .replace(/\*\//g, "* /")
    .replace(/\s+/g, " ")
    .trim();
  return clean ? `${indent}/** ${clean} */\n` : "";
};

/**
 * The document comes over the network, and its names become names in our code. So each one has to be a plain name: a
 * piece of code would be published with the library. Texts are safe, because they only become comments.
 */
const checkNames = (spec) => {
  const need = (what, value, form) => {
    if (typeof value !== "string" || !form.test(value))
      fail(`the document has ${what} that is no plain name: ${JSON.stringify(value)}`);
  };
  const walk = (value) => {
    if (typeof value !== "object" || value === null) return;
    // Also keeps openapi-typescript from fetching another address, or reading a file.
    if ("$ref" in value && typeof value.$ref !== "object")
      need("a reference", value.$ref, /^#\/components\/\w+\/[\w-]+$/);
    if ("x-data-schema" in value) need("a schema", refName(value["x-data-schema"]) ?? value["x-data-schema"], /^\w+$/);
    for (const one of Object.values(value.discriminator?.mapping ?? {}))
      need("a reference", one, /^(#\/components\/schemas\/)?\w+$/);
    Object.values(value).forEach(walk);
  };
  walk(spec);
  for (const part of Object.values(spec.components ?? {}))
    for (const name of Object.keys(part)) need("a component", name, /^[\w-]+$/);
  for (const name of Object.keys(spec.components?.schemas ?? {})) need("a schema", name, /^[A-Za-z]\w*$/);
  const parameters = Object.values(spec.components?.parameters ?? {});
  for (const [path, methods] of Object.entries(spec.paths)) {
    need("an address", path, /^(\/([\w.-]+|\{[a-z]\w*\}))+$/);
    for (const [method, operation] of Object.entries(methods)) {
      if (method === "parameters") parameters.push(...operation);
      if (!operation?.operationId) continue;
      need("a method", method, /^(get|put|post|delete|patch|head|options)$/);
      need("a call", operation.operationId, /^\w+$/);
      parameters.push(...(operation.parameters ?? []));
    }
  }
  for (const { $ref, name, in: place } of parameters)
    if (!$ref) need("a parameter", name, place === "header" ? /^[\w-]+$/ : /^[A-Za-z]\w*$/);
};

/** Every call of the document as { id, method, path, ...operation }. */
const callsOf = (spec) =>
  Object.entries(spec.paths).flatMap(([path, methods]) =>
    Object.entries(methods)
      .filter(([, operation]) => operation?.operationId)
      .map(([method, operation]) => ({ ...operation, id: operation.operationId, method: method.toUpperCase(), path })),
  );
const isToolCall = (call) => call.method === "POST" && /^\/v1\/tools\/[a-z0-9-]+$/.test(call.path);
/** Starts one tool on many files. */
const isBatchCall = (call) => call.method === "POST" && /^\/v1\/batches\/[a-z0-9-]+$/.test(call.path);
const bodyOf = (call) => refName(call.requestBody?.content?.["application/json"]?.schema);

const renderTools = (calls) => {
  const tools = calls.filter(isToolCall).map((call) => ({ call, name: call.path.split("/").pop() }));
  const inputs = tools.map(({ call, name }) => {
    const input = bodyOf(call) ?? fail(`${name} has no named input schema`);
    return `${comment(call.summary, "  ")}  "${name}": Partial<Schemas["${input}"]>;`;
  });
  const batches = calls.filter(isBatchCall).map((call) => {
    const name = call.path.split("/").pop();
    if (!tools.some((tool) => tool.name === name))
      fail(`${call.path} is a batch of a tool that the document does not have`);
    const input = bodyOf(call) ?? fail(`a batch of ${name} has no named input schema`);
    return `${comment(call.summary, "  ")}  "${name}": Batch<"${name}", Schemas["${input}"]>;`;
  });
  const data = tools
    .filter(({ call }) => call["x-data-schema"])
    .map(({ call, name }) => {
      const schema = call["x-data-schema"];
      const ref = refName(schema) ?? String(schema).split("/").pop();
      return `  "${name}": Schemas["${ref}"];`;
    });
  return (
    'import type { components } from "./openapi.js";\n\n' +
    'type Schemas = components["schemas"];\n\n' +
    "/**\n * What each tool takes. Every field may be left out here, also one the tool needs: the API looks at that when the\n" +
    " * call is made, so an option that is no longer needed one day breaks no code. A misspelt field is an error.\n */\n" +
    `export interface ToolInputs {\n${inputs.join("\n")}\n}\n\n` +
    'type Batch<Tool extends keyof ToolInputs, Input> = Partial<Omit<Input, "jobs">> & {\n' +
    "  /** A list, when the options differ or a job takes several files. Each entry is what `run()` takes for one job. */\n" +
    "  jobs?: ToolInputs[Tool][];\n};\n\n" +
    "/** What a batch of each tool takes: `files` with the options for all of them, or `jobs`. */\n" +
    `export interface BatchInputs {\n${batches.join("\n")}\n}\n\n` +
    `/** The facts a tool puts into \`data\` of its job. A tool that is not here gives none. */\nexport interface ToolData {\n${data.join("\n")}\n}\n`
  );
};

const renderResources = (spec, calls, names) => {
  const others = calls.filter((call) => !isToolCall(call) && !isBatchCall(call));
  for (const call of others) {
    if (!(call.id in names.calls)) fail(`${call.method} ${call.path} (${call.id}) has no entry in names.json`);
  }
  for (const id of Object.keys(names.calls)) {
    if (!others.some((call) => call.id === id)) fail(`names.json names ${id}, which the document does not have`);
  }
  const groups = new Map();
  for (const call of others) {
    const publicName = names.calls[call.id];
    if (!publicName) continue;
    const [group, method] = publicName.split(".");
    const parameters = (call.parameters ?? []).map((parameter) =>
      parameter.$ref ? spec.components.parameters[refName(parameter)] : parameter,
    );
    const pathParameters = parameters.filter((parameter) => parameter.in === "path");
    const hasQuery = parameters.some((parameter) => parameter.in === "query");
    const takesKey = parameters.some((parameter) => parameter.name === "Idempotency-Key");
    const body = bodyOf(call);
    const answer = Object.entries(call.responses).find(([status]) => /^2/.test(status))?.[1];
    const answerSchema = refName(answer?.content?.["application/json"]?.schema);
    const fields = spec.components.schemas[answerSchema]?.properties;
    const isList = Boolean(fields?.next_cursor && fields?.data);

    const args = pathParameters.map((parameter) => `${parameter.name}: string`);
    if (body) args.push(`input: Partial<Schemas["${body}"]>${call.requestBody.required ? "" : " = {}"}`);
    if (hasQuery) args.push(`query: Query<"${call.id}"> = {}`);
    args.push("options: RequestOptions = {}");
    const path = pathParameters.length
      ? `\`${call.path.replace(/\{(\w+)\}/g, (_, name) => `\${segment(${name})}`)}\``
      : JSON.stringify(call.path);
    const request = [`method: "${call.method}"`, `path: ${path}`];
    if (hasQuery) request.push("query");
    if (body) request.push("json: input");
    if (call.security?.length === 0) request.push("auth: false");
    if (takesKey) request.push("takesKey: true");
    else if (!["GET", "DELETE"].includes(call.method) && !names.safeToRepeat.includes(call.id))
      request.push('repeat: "refused"');

    let result = answerSchema ? `Schemas["${answerSchema}"]` : "void";
    let run = `this.#client.json<${result}>({ ${request.join(", ")} }, options)`;
    let returns = `Promise<${result}>`;
    if (isList) {
      const item = refName(fields.data.items);
      result = `Schemas["${item}"]`;
      returns = `Pages<${result}>`;
      run = `new Pages<${result}>(this.#client, { ${request.join(", ")} }, options)`;
    }
    const text = `${comment(call.summary, "  ")}  ${method}(${args.join(", ")}): ${returns} {\n    return ${run};\n  }`;
    groups.set(group, [...(groups.get(group) ?? []), text]);
  }
  const classes = [...groups].map(
    ([group, methods]) =>
      `export class ${pascal(group)} {\n  readonly #client: Transport;\n  constructor(client: Transport) {\n    this.#client = client;\n  }\n\n${methods.join("\n\n")}\n}`,
  );
  return (
    'import { Pages } from "../pages.js";\n' +
    'import { type RequestOptions, segment, type Transport } from "../transport.js";\n' +
    'import type { components, operations } from "./openapi.js";\n\n' +
    'type Schemas = components["schemas"];\n' +
    "// A filter that takes several values also takes one.\n" +
    "type OneOrMore<T> = { [K in keyof T]: T[K] | (NonNullable<T[K]> extends readonly (infer One)[] ? One : never) };\n" +
    'type Query<Id extends keyof operations> = OneOrMore<NonNullable<operations[Id]["parameters"]["query"]>>;\n\n' +
    `${classes.join("\n\n")}\n`
  );
};

const render = async (specText) => {
  const spec = JSON.parse(specText);
  checkNames(spec);
  const manifest = JSON.parse(await readFile(noticeManifestPath, "utf8"));
  const names = JSON.parse(await readFile(namesPath, "utf8"));
  const calls = callsOf(spec);
  const header =
    `// SPDX-License-Identifier: ${manifest.notice.spdxLicense}\n` +
    manifest.notice.sourceHeaderLines.map((line) => `// ${line}\n`).join("") +
    "// Generated by scripts/generate.mjs from openapi/openapi.json and names.json.\n" +
    "// Do not edit: run `npm run generate` after the API's OpenAPI document changes.\n\n";
  // A field that takes a file also takes one from this side: bytes, a Blob, fromPath(...) or another job.
  const FILE = ts.factory.createTypeReferenceNode("FileInput");
  const ast = await openapiTS(spec, {
    alphabetize: true,
    exportType: true,
    defaultNonNullable: false,
    inject: 'import type { FileInput } from "../files.js";\n',
    transform: (schema) => {
      if (schema["x-group"] !== "file" || !("maxLength" in schema || schema.type === "array")) return undefined;
      return schema.type === "array" ? ts.factory.createArrayTypeNode(FILE) : FILE;
    },
  });
  return {
    "openapi.ts": `${header}${astToString(ast)}`,
    "tools.ts": `${header}${renderTools(calls)}`,
    "resources.ts": `${header}${renderResources(spec, calls, names)}`,
    "spec-version.ts":
      `${header}/** The version of the OpenAPI document this library was made from. */\n` +
      `export const API_SPEC_VERSION = ${JSON.stringify(spec.info?.version ?? "unknown")};\n`,
  };
};

if (args.has("--live")) {
  const [live, committed] = await Promise.all([fetchSpec(), readFile(specPath, "utf8")]);
  if (live !== committed) {
    console.error(
      `generate: openapi/openapi.json differs from ${SPEC_URL}. Run \`npm run generate -- --fetch\`, ` +
        "update the client for any new operation, and release.",
    );
    process.exit(2);
  }
  console.log("generate: openapi/openapi.json matches the live spec");
  process.exit(0);
}

if (args.has("--fetch")) await writeFile(specPath, await fetchSpec());

const files = await render(await readFile(specPath, "utf8"));

if (args.has("--check")) {
  for (const [name, text] of Object.entries(files)) {
    const current = await readFile(generated(name), "utf8").catch(() => "");
    if (current !== text)
      fail(`src/generated/${name} is out of date with openapi/openapi.json. Run \`npm run generate\`.`);
  }
  console.log("generate: src/generated/ is up to date");
  process.exit(0);
}

await Promise.all(Object.entries(files).map(([name, text]) => writeFile(generated(name), text)));
console.log(`generate: wrote ${Object.keys(files).join(", ")} into src/generated/`);
