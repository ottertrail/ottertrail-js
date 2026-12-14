import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import { OttertrailError } from "./errors.ts";
import {
  backoff,
  isRelease,
  MAX_ATTEMPTS,
  MAX_WAIT_MS,
  networkMessage,
  parseRetryAfter,
  readHost,
  readJson,
  readTimeout,
  refusal,
} from "./instance.ts";
import { INVALID_SECRET_KEY, SECRET_KEY_VARIABLE, secretKeyProblem } from "./secret-key.ts";
import { cleanUserId } from "./user-id.ts";

const MAX_EVENTS = 50;
const MAX_NAME = 200;
const MAX_PATH = 2_048;
const MAX_PROPERTIES = 30;
const MAX_PROPERTY_NAME = 100;
const MAX_PROPERTY_TEXT = 500;
const MAX_PROPERTIES_BYTES = 8_192;
/** The latest time that a JavaScript Date can hold, which the instance takes too. */
const MAX_TIME = 8_640_000_000_000_000;
// The tracker's, which mean a page and a visit, and those that a later version may give a meaning.
const RESERVED = new Set([
  "pageview",
  "engagement",
  "experiment",
  "error",
  "outbound_link",
  "file_download",
  "not_found",
  "vitals",
]);
const ENVIRONMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const UUID = /^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$/;
const CONTROL = /[\p{Cc}\p{Cs}]/u;
/** Text that the instance can store: no NUL, and no half of a character. */
const isText = (text: string) => !text.includes("\0") && !/\p{Cs}/u.test(text);
/** Characters as the instance counts them: an emoji is one. */
const charactersIn = (text: string) => text.match(/./gsu)?.length ?? 0;

/** One event of a signed-in user, sent from your server. */
export interface TrackEvent {
  /** The event's name, 1 to 200 characters. The tracker's names, such as `pageview`, are refused. */
  name: string;
  /** The user's ID: a string, or a safe integer. It is trimmed, as `signUserId()` trims it. */
  userId: string | number;
  /** At most 30 properties, each a string (at most 500 characters), a number, a boolean, or null. */
  properties?: Readonly<Record<string, string | number | boolean | null>>;
  /** The page that the event belongs to, such as `/checkout`. */
  path?: string;
  /** When it happened: a Date, or milliseconds since 1970. Default: now. */
  occurredAt?: Date | number;
  /** A UUID. Default: a new random one. The instance stores an event once for each ID. */
  id?: string;
}

export interface TrackOptions {
  /** The instance's address, such as `https://name.ottertrail.app`. Default: `OTTERTRAIL_HOST`. */
  host?: string;
  /** The project's secret key. Default: `OTTERTRAIL_SECRET_KEY`. */
  secretKey?: string;
  /** Such as `staging`. Default: production. */
  environment?: string;
  /** Such as `api@2.3.0`. */
  release?: string;
  /** How long to wait for each attempt, in milliseconds. Default: 10,000. */
  timeout?: number;
}

/** What the instance did with the events. */
export interface TrackResult {
  /** Stored, retries of events that it stored before included. */
  stored: number;
  /** Not stored, because they happened more than 24 hours ago. */
  tooOld: number;
  /** Not stored, because of the instance's plan. */
  ignored: number;
}

export { OttertrailError };

interface SentEvent {
  id: string;
  name: string;
  occurredAt: number;
  userId: string;
  path?: string;
  properties?: Record<string, Property>;
}

/**
 * Sends events of signed-in users from your server to Ottertrail, in one request, and waits for
 * the instance's answer. They show in Users, Retention, and Custom events, not in Web analytics.
 *
 * @param events One event, or a list of 1 to 50.
 * @param options The instance, the key, the environment, the release, and the timeout.
 * @returns How many events the instance stored, and how many it did not store, and why.
 * @throws {TypeError} If an event or an option is not valid. Nothing is sent then.
 * @throws {OttertrailError} If the instance refused the events, or did not answer after 3 tries.
 */
export function track(
  events: TrackEvent | readonly TrackEvent[],
  options: TrackOptions = {},
): Promise<TrackResult> {
  return trackWith(events, options, (milliseconds) => delay(milliseconds));
}

/** `track()`, with the wait between attempts given, for the tests. */
export async function trackWith(
  events: unknown,
  options: unknown,
  sleep: (milliseconds: number) => Promise<void>,
): Promise<TrackResult> {
  const sent = readEvents(events);
  const { origin, secretKey, timeout, environment, release } = readOptions(options);
  const body = JSON.stringify({ v: 1, environment, release, events: sent });
  const url = new URL("/api/server-events", origin);

  for (let attempt = 1; ; attempt++) {
    let response: Response;
    let text: string;
    try {
      response = await fetch(url, {
        method: "POST",
        headers: { authorization: `Bearer ${secretKey}`, "content-type": "application/json" },
        body,
        // The key goes only to the address that was given.
        redirect: "manual",
        signal: AbortSignal.timeout(timeout),
      });
      text = await response.text();
    } catch (error) {
      if (attempt < MAX_ATTEMPTS) {
        await sleep(backoff(attempt));
        continue;
      }
      throw new OttertrailError(
        `Ottertrail: could not reach the instance: ${networkMessage(error)}.`,
        { cause: error },
      );
    }

    const { status } = response;
    if (status === 202) return readResult(text);
    if ((status === 429 || status === 503) && attempt < MAX_ATTEMPTS) {
      const asked = parseRetryAfter(response.headers.get("retry-after"));
      await sleep(Math.min(asked ?? backoff(attempt), MAX_WAIT_MS));
      continue;
    }
    throw refusal(status, text, "track()");
  }
}

function readEvents(events: unknown): SentEvent[] {
  if (!Array.isArray(events)) return [readEvent(events)];
  if (events.length === 0 || events.length > MAX_EVENTS) {
    throw new TypeError(`Ottertrail: send 1 to ${MAX_EVENTS} events at a time.`);
  }
  return events.map((event: unknown, index) => {
    try {
      return readEvent(event);
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
      throw new TypeError(
        error.message.replace(/^Ottertrail: /, `Ottertrail: events[${index}]: `),
        { cause: error },
      );
    }
  });
}

function readEvent(event: unknown): SentEvent {
  if (typeof event !== "object" || event === null || Array.isArray(event)) {
    throw new TypeError("Ottertrail: an event must be an object with a name and a userId.");
  }
  const [name, userId, properties, path, occurredAt, id] = [
    "name",
    "userId",
    "properties",
    "path",
    "occurredAt",
    "id",
  ].map((field): unknown => Reflect.get(event, field));
  const sent: SentEvent = {
    id: readId(id),
    name: readName(name),
    occurredAt: readTime(occurredAt),
    userId: cleanUserId(userId),
  };
  if (path !== undefined) sent.path = readPath(path);
  if (properties !== undefined) sent.properties = readProperties(properties);
  return sent;
}

function readName(name: unknown): string {
  if (typeof name !== "string")
    throw new TypeError("Ottertrail: the event's name must be a string.");
  const length = charactersIn(name);
  if (length === 0 || length > MAX_NAME) {
    throw new TypeError(`Ottertrail: the event's name must be 1 to ${MAX_NAME} characters.`);
  }
  if (CONTROL.test(name)) {
    throw new TypeError(
      "Ottertrail: the event's name must not contain control characters or unpaired surrogates.",
    );
  }
  if (RESERVED.has(name)) {
    throw new TypeError(
      `Ottertrail: "${name}" is a name of the tracker's own events. These names cannot be sent: ${[...RESERVED].join(", ")}.`,
    );
  }
  return name;
}

function readId(id: unknown): string {
  if (id === undefined) return randomUUID();
  if (typeof id !== "string" || !UUID.test(id)) {
    throw new TypeError("Ottertrail: the event's id must be a UUID.");
  }
  return id;
}

function readTime(occurredAt: unknown): number {
  if (occurredAt === undefined) return Date.now();
  const time = occurredAt instanceof Date ? occurredAt.getTime() : occurredAt;
  if (typeof time !== "number" || !Number.isInteger(time) || time < 0 || time > MAX_TIME) {
    throw new TypeError(
      "Ottertrail: occurredAt must be a valid Date, or a whole number of milliseconds since 1970.",
    );
  }
  return time;
}

function readPath(path: unknown): string {
  const problem = `Ottertrail: the path must start with one /, such as /checkout, and have at most ${MAX_PATH.toLocaleString("en-US")} characters, without control characters.`;
  if (typeof path !== "string" || !path.startsWith("/") || /^\/[/\\]/.test(path)) {
    throw new TypeError(problem);
  }
  if (charactersIn(path) > MAX_PATH || CONTROL.test(path)) throw new TypeError(problem);
  // The instance measures the path as a URL has it, with its special characters encoded.
  if (new URL(path, "https://server.invalid").pathname.length > MAX_PATH) {
    throw new TypeError(
      `Ottertrail: the path must have at most ${MAX_PATH.toLocaleString("en-US")} characters once it is encoded for a URL.`,
    );
  }
  return path;
}

function readProperties(properties: unknown): Record<string, Property> {
  if (typeof properties !== "object" || properties === null || !isPlain(properties)) {
    throw new TypeError("Ottertrail: an event's properties must be a plain object.");
  }
  const entries = Object.entries(properties);
  if (entries.length > MAX_PROPERTIES) {
    throw new TypeError(`Ottertrail: an event can have at most ${MAX_PROPERTIES} properties.`);
  }
  const read: Record<string, Property> = {};
  for (const [name, value] of entries) {
    if (name.length === 0 || name.length > MAX_PROPERTY_NAME || !isText(name)) {
      throw new TypeError(
        `Ottertrail: a property's name must be 1 to ${MAX_PROPERTY_NAME} characters, without NUL or unpaired surrogates.`,
      );
    }
    if (typeof value === "string" && (value.length > MAX_PROPERTY_TEXT || !isText(value))) {
      throw new TypeError(
        `Ottertrail: the property "${name}" must have at most ${MAX_PROPERTY_TEXT} characters, without NUL or unpaired surrogates.`,
      );
    }
    if (!isProperty(value)) {
      throw new TypeError(
        `Ottertrail: the property "${name}" must be a string, a finite number, a boolean, or null.`,
      );
    }
    read[name] = value;
  }
  if (Buffer.byteLength(JSON.stringify(read)) > MAX_PROPERTIES_BYTES) {
    throw new TypeError("Ottertrail: an event's properties must be at most 8 KB as JSON.");
  }
  return read;
}

type Property = string | number | boolean | null;

const isProperty = (value: unknown): value is Property =>
  value === null ||
  typeof value === "string" ||
  typeof value === "boolean" ||
  (typeof value === "number" && Number.isFinite(value));

function isPlain(value: object): boolean {
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

interface Options {
  origin: string;
  secretKey: string;
  timeout: number;
  environment: string | undefined;
  release: string | undefined;
}

function readOptions(options: unknown): Options {
  if (typeof options !== "object" || options === null) {
    throw new TypeError("Ottertrail: the options must be an object.");
  }
  const given = (name: keyof TrackOptions): unknown => Reflect.get(options, name);
  return {
    origin: readHost(given("host"), "track()"),
    secretKey: readSecretKey(given("secretKey") ?? process.env[SECRET_KEY_VARIABLE]),
    timeout: readTimeout(given("timeout")),
    environment: readEnvironment(given("environment")),
    release: readRelease(given("release")),
  };
}

// The messages never include the key: it is a secret.
function readSecretKey(secretKey: unknown): string {
  const problem = secretKeyProblem(secretKey);
  if (problem === "missing") {
    throw new TypeError(
      `Ottertrail: no secret key. Pass secretKey to track(), or set ${SECRET_KEY_VARIABLE}.`,
    );
  }
  if (problem !== null || typeof secretKey !== "string") {
    throw new TypeError(`Ottertrail: ${INVALID_SECRET_KEY}`);
  }
  return secretKey;
}

function readEnvironment(environment: unknown): string | undefined {
  if (environment === undefined) return undefined;
  if (typeof environment !== "string" || !ENVIRONMENT.test(environment)) {
    throw new TypeError(
      "Ottertrail: the environment must be 1 to 64 letters, digits, dots, underscores, or hyphens, and start with a letter or a digit.",
    );
  }
  return environment;
}

function readRelease(release: unknown): string | undefined {
  if (release === undefined) return undefined;
  if (typeof release !== "string" || !isRelease(release)) {
    throw new TypeError(
      "Ottertrail: the release must be 1 to 200 characters, without spaces or control characters.",
    );
  }
  return release;
}

const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function readResult(text: string): TrackResult {
  const body = readJson(text);
  const [stored, tooOld, ignored] = ["stored", "tooOld", "ignored"].map((name): unknown =>
    Reflect.get(body, name),
  );
  if (!isCount(stored) || !isCount(tooOld) || !isCount(ignored)) {
    throw new OttertrailError(
      "Ottertrail: the instance answered 202, but its answer could not be read.",
      { status: 202 },
    );
  }
  return { stored, tooOld, ignored };
}
