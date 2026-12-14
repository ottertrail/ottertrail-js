import { readFileSync } from "node:fs";
import { createServer } from "node:http";

import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";

import { OPERATIONS, OttertrailApi } from "../src/api/methods.ts";
import { Ottertrail } from "../src/index.ts";

// The copy of the instance's file. `pnpm run api:update` copies a newer one.
const spec: unknown = JSON.parse(readFileSync(new URL("openapi.json", import.meta.url), "utf8"));

interface SpecOperation {
  name: string;
  method: string;
  path: string;
  params: "none" | "query" | "body";
}

const field = (value: unknown, name: string): unknown =>
  typeof value === "object" && value !== null ? Reflect.get(value, name) : undefined;

function operationsOf(document: unknown): SpecOperation[] {
  const paths = field(document, "paths");
  if (typeof paths !== "object" || paths === null) throw new Error("The file has no paths.");
  return Object.entries(paths).flatMap(([path, item]: [string, unknown]) =>
    ["get", "post", "put", "patch", "delete"].flatMap((method): SpecOperation[] => {
      const operation = field(item, method);
      if (operation === undefined) return [];
      const id = field(operation, "operationId");
      if (typeof id !== "string") throw new Error(`${method} ${path} has no operationId.`);
      const parameters = field(operation, "parameters");
      const hasQuery =
        Array.isArray(parameters) &&
        parameters.some(
          (parameter: unknown) =>
            field(parameter, "in") === "query" || field(parameter, "$ref") !== undefined,
        );
      const hasBody = field(operation, "requestBody") !== undefined;
      return [
        {
          name: id.replace(/_([a-z0-9])/g, (_, letter: string) => letter.toUpperCase()),
          method: method.toUpperCase(),
          path,
          params: hasBody ? "body" : hasQuery ? "query" : "none",
        },
      ];
    }),
  );
}

const operations = operationsOf(spec);
const KEY = `otk_${"0123456789abcdef".repeat(4)}`;

const methodNames = Object.getOwnPropertyNames(OttertrailApi.prototype).filter(
  (name) => name !== "constructor",
);

describe("the client is in step with openapi.json", () => {
  test("the file has the operations of v1", () => {
    expect(field(spec, "openapi")).toMatch(/^3\.1\./);
    expect(operations.length).toBeGreaterThanOrEqual(76);
    expect(operations.filter((operation) => operation.method === "DELETE")).toEqual([]);
  });

  test.each(operations)("$name: $method $path", (operation) => {
    expect(Reflect.get(OPERATIONS, operation.name)).toEqual({
      method: operation.method,
      path: operation.path,
      params: operation.params,
    });
    expect(typeof Reflect.get(Ottertrail.prototype, operation.name)).toBe("function");
  });

  test("each method names an operation of the file", () => {
    const names = new Set(operations.map((operation) => operation.name));
    expect(Object.keys(OPERATIONS).filter((name) => !names.has(name))).toEqual([]);
    expect(methodNames.filter((name) => !names.has(name))).toEqual([]);
    expect(methodNames).toHaveLength(names.size);
  });
});

describe("each method sends its operation's request", () => {
  const received: { method: string; url: string }[] = [];
  const server = createServer((request, response) => {
    received.push({ method: request.method ?? "", url: request.url ?? "" });
    request.resume();
    request.on("end", () => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end("{}");
    });
  });
  let client: Ottertrail;

  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("No port.");
    client = new Ottertrail({ host: `http://127.0.0.1:${address.port}`, apiKey: KEY });
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  test.each(operations)("$name", async (operation) => {
    const names = [...operation.path.matchAll(/\{([^}]+)\}/g)].map((match) => match[1]);
    const values = names.map((_, index) => `value-${index}`);
    const method: unknown = Reflect.get(client, operation.name);
    if (typeof method !== "function") throw new Error(`No method ${operation.name}.`);
    const args: unknown[] = operation.params === "body" ? [...values, {}] : values;
    await expect(Reflect.apply(method, client, args)).resolves.toEqual({});
    let index = 0;
    const path = operation.path.replace(/\{[^}]+\}/g, () => `value-${index++}`);
    expect(received.at(-1)).toEqual({ method: operation.method, url: path });
  });
});
