import { setTimeout as delay } from "node:timers/promises";

import { OttertrailError, OttertrailNetworkError } from "../errors.ts";
import {
  backoff,
  MAX_ATTEMPTS,
  MAX_WAIT_MS,
  networkMessage,
  parseOrigin,
  parseRetryAfter,
  readHost,
  readTimeout,
  refusal,
} from "../instance.ts";
import type { JsonObject } from "./json.ts";
import { OPERATIONS, type OperationName, OttertrailApi } from "./methods.ts";

/** The variable that the API key is read from. */
export const API_KEY_VARIABLE = "OTTERTRAIL_API_KEY";

const API_KEY = /^otk_[0-9a-f]{64}$/;
/** Answers that a later attempt can pass: rate limits, and a proxy or a database that is away. */
const RETRY_STATUSES = new Set([429, 502, 503, 504]);
const CLIENT = "the API client";

type Sleep = (milliseconds: number) => Promise<void>;

export interface OttertrailOptions {
  /** The instance's address, such as `https://name.ottertrail.app`. Default: `OTTERTRAIL_HOST`. */
  host?: string;
  /** A person's API key, `otk_` and 64 lower-case hex characters. Default: `OTTERTRAIL_API_KEY`. */
  apiKey?: string;
  /** How long to wait for each attempt, in milliseconds. Default: 10,000. */
  timeout?: number;
}

let setSleep: (client: Ottertrail, sleep: Sleep) => void;

/**
 * A client of the instance's API at `/api/v1`, with one method for each operation.
 *
 * Each method returns the decoded JSON object of the answer. A later version of the API can add
 * fields to an answer: read only the fields that you know.
 *
 * @example
 * const ottertrail = new Ottertrail(); // Reads OTTERTRAIL_HOST and OTTERTRAIL_API_KEY.
 * const { projects } = await ottertrail.listProjects();
 */
export class Ottertrail extends OttertrailApi {
  // Private fields: util.inspect, console.log, and JSON.stringify do not show them.
  readonly #origin: string;
  readonly #apiKey: string;
  readonly #timeout: number;
  #sleep: Sleep = (milliseconds) => delay(milliseconds);

  static {
    setSleep = (client, sleep) => {
      client.#sleep = sleep;
    };
  }

  /**
   * @throws {TypeError} If the address, the key, or the timeout is not valid. The message never
   *   contains the key.
   */
  constructor(options: OttertrailOptions = {}) {
    super();
    if (typeof options !== "object" || options === null) {
      throw new TypeError("Ottertrail: the options must be an object.");
    }
    this.#origin = readHost(options.host, "new Ottertrail()");
    this.#apiKey = readApiKey(options.apiKey ?? process.env[API_KEY_VARIABLE]);
    this.#timeout = readTimeout(options.timeout);
  }

  protected async call(
    name: OperationName,
    path: readonly string[],
    params?: object,
  ): Promise<JsonObject> {
    const operation = OPERATIONS[name];
    const url = new URL(fillPath(operation.path, path), this.#origin);
    let body: string | undefined;
    if (operation.params === "query") addQuery(url, params);
    else if (operation.params === "body") body = JSON.stringify(readBody(params));

    // A POST is sent again only after 429: the instance refused it before it did any work.
    const retries = (status: number | undefined) =>
      operation.method === "POST"
        ? status === 429
        : status === undefined || RETRY_STATUSES.has(status);

    for (let attempt = 1; ; attempt++) {
      let response: Response;
      let text: string;
      try {
        response = await fetch(url, {
          method: operation.method,
          headers: {
            accept: "application/json",
            authorization: `Bearer ${this.#apiKey}`,
            ...(body === undefined ? {} : { "content-type": "application/json" }),
          },
          body,
          // The key goes only to the address that was given.
          redirect: "manual",
          signal: AbortSignal.timeout(this.#timeout),
        });
        text = await response.text();
      } catch (error) {
        if (attempt < MAX_ATTEMPTS && retries(undefined)) {
          await this.#sleep(backoff(attempt));
          continue;
        }
        throw new OttertrailNetworkError(
          `Ottertrail: could not reach the instance: ${networkMessage(error)}.`,
          error,
        );
      }

      const { status } = response;
      if (status >= 200 && status < 300) return readAnswer(status, text);
      if (attempt < MAX_ATTEMPTS && retries(status)) {
        const asked = parseRetryAfter(response.headers.get("retry-after"));
        await this.#sleep(Math.min(asked ?? backoff(attempt), MAX_WAIT_MS));
        continue;
      }
      throw refused(status, text, response.headers.get("location"));
    }
  }
}

/** A client whose waits between attempts are given, for the tests. */
export function clientWith(options: OttertrailOptions, sleep: Sleep): Ottertrail {
  const client = new Ottertrail(options);
  setSleep(client, sleep);
  return client;
}

// The messages never include the key: it is a secret.
function readApiKey(apiKey: unknown): string {
  if (apiKey === undefined || apiKey === "") {
    throw new TypeError(
      `Ottertrail: no API key. Pass apiKey to new Ottertrail(), or set ${API_KEY_VARIABLE}. Create a key on API keys, in the account's menu of the dashboard.`,
    );
  }
  if (typeof apiKey !== "string" || !API_KEY.test(apiKey)) {
    throw new TypeError(
      "Ottertrail: the API key is not valid. Use a key from API keys, in the account's menu of the dashboard: otk_ followed by 64 lower-case hex characters.",
    );
  }
  return apiKey;
}

function fillPath(template: string, values: readonly unknown[]): string {
  const names = [...template.matchAll(/\{([^}]+)\}/g)].map((match) => match[1]);
  if (values.length !== names.length) {
    throw new TypeError(
      `Ottertrail: ${template} takes ${names.length} path parameters, not ${values.length}.`,
    );
  }
  let index = 0;
  return template.replace(/\{([^}]+)\}/g, (_, name: string) => {
    const value = values[index++];
    if (typeof value !== "string" || value === "" || value === "." || value === "..") {
      throw new TypeError(`Ottertrail: ${name} must be text that is not empty, ".", or "..".`);
    }
    return encodeURIComponent(value);
  });
}

type QueryValue = string | number | boolean;

const isQueryValue = (value: unknown): value is QueryValue =>
  typeof value === "string" ||
  typeof value === "boolean" ||
  (typeof value === "number" && Number.isFinite(value));

function addQuery(url: URL, query: unknown): void {
  if (query === undefined) return;
  if (!isPlainObject(query)) throw new TypeError("Ottertrail: the query must be a plain object.");
  for (const [name, value] of Object.entries(query)) {
    if (value === undefined) continue;
    const values: unknown[] = Array.isArray(value) ? value : [value];
    for (const item of values) {
      if (!isQueryValue(item)) {
        throw new TypeError(
          `Ottertrail: the query parameter ${JSON.stringify(name)} must be a string, a finite number, a boolean, or a list of them.`,
        );
      }
      url.searchParams.append(name, String(item));
    }
  }
}

function readBody(body: unknown): object {
  if (!isPlainObject(body)) throw new TypeError("Ottertrail: the body must be a plain object.");
  return body;
}

function isPlainObject(value: unknown): value is object {
  if (typeof value !== "object" || value === null) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** JSON.parse gives only JSON values, so a plain object of it is a JSON object. */
const isJsonObject = (value: unknown): value is JsonObject => isPlainObject(value);

function readAnswer(status: number, text: string): JsonObject {
  try {
    const body: unknown = JSON.parse(text);
    if (isJsonObject(body)) return body;
  } catch {
    // The error below says so.
  }
  throw new OttertrailError(
    `Ottertrail: the instance answered ${status}, but its answer is not a JSON object.`,
    { status },
  );
}

function refused(status: number, text: string, location: string | null): OttertrailError {
  const error = refusal(status, text, CLIENT);
  if (status < 300 || status >= 400 || location === null) return error;
  // An instance that moved to a domain of its own redirects there.
  let target: string | undefined;
  try {
    const parsed = parseOrigin(new URL(location).origin);
    if ("origin" in parsed) target = parsed.origin;
  } catch {
    // A relative or broken address names no other instance.
  }
  if (target === undefined) return error;
  return new OttertrailError(
    `${error.message} The instance redirects to ${target}: use it as the host.`,
    {
      status,
      code: error.code,
      serverMessage: error.serverMessage,
    },
  );
}
