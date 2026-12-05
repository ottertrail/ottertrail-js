import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

import { afterEach, beforeEach, describe, expect, test, vi } from "vite-plus/test";

import { OttertrailError, track, type TrackEvent, type TrackOptions } from "../src/index.ts";
import { trackWith } from "../src/track.ts";

const KEY = `sk_${"0123456789abcdef".repeat(4)}`;
const ID = "6f1c2a4e-8b3d-4e5f-9a7b-1c2d3e4f5a6b";
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

interface Received {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
  body: string;
}

type Handler = (response: ServerResponse) => void;

let origin: string;
let requests: Received[];
let handlers: Handler[];
let close: () => Promise<void>;
let waits: number[];

const sleep = (milliseconds: number) => {
  waits.push(milliseconds);
  return Promise.resolve();
};

/** Answers each request in turn; the last one answers every request after it. */
const answer = (...next: Handler[]) => {
  handlers = next;
};

function json(status: number, body: unknown, headers: Record<string, string> = {}): Handler {
  return (response) => {
    response.writeHead(status, { "content-type": "application/json", ...headers });
    response.end(JSON.stringify(body));
  };
}

const accepted = (stored = 1, tooOld = 0, ignored = 0) => json(202, { stored, tooOld, ignored });

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null) throw new Error("Expected an object.");
  return Object.fromEntries(Object.entries(value));
}

const bodyOf = (request: Received | undefined) => asRecord(JSON.parse(request?.body ?? "null"));

function eventsOf(request: Received | undefined): Record<string, unknown>[] {
  const { events } = bodyOf(request);
  if (!Array.isArray(events)) throw new Error("Expected a list of events.");
  return events.map((sent: unknown) => asRecord(sent));
}

beforeEach(async () => {
  requests = [];
  waits = [];
  handlers = [accepted()];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      requests.push({
        method: request.method ?? "",
        url: request.url ?? "",
        headers: request.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      });
      const handler = handlers.length > 1 ? handlers.shift() : handlers[0];
      handler?.(response);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("No port.");
  origin = `http://127.0.0.1:${address.port}`;
  close = () =>
    new Promise((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await close();
});

const event: TrackEvent = { name: "subscription_started", userId: "42" };

const send = (events: unknown, options: TrackOptions = {}) =>
  trackWith(events, { host: origin, secretKey: KEY, ...options }, sleep);

async function failure(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("Expected it to fail.");
}

async function typeError(promise: Promise<unknown>): Promise<TypeError> {
  const error = await failure(promise);
  if (!(error instanceof TypeError)) throw new Error(`Expected a TypeError: ${String(error)}`);
  return error;
}

async function ottertrailError(promise: Promise<unknown>): Promise<OttertrailError> {
  const error = await failure(promise);
  if (!(error instanceof OttertrailError))
    throw new Error(`Expected an OttertrailError: ${String(error)}`);
  return error;
}

describe("the request", () => {
  test("sends one batch, as the instance takes it, and returns its counts", async () => {
    answer(accepted(2, 1, 0));
    const result = await track(
      [
        {
          id: ID,
          name: "subscription_started",
          userId: "42",
          path: "/checkout",
          properties: { plan: "team", seats: 5, trial: false, coupon: null },
          occurredAt: 1_796_457_690_086,
        },
        { name: "invoice_paid", userId: 7, occurredAt: new Date(1_796_457_690_000) },
      ],
      {
        host: `${origin}/`,
        secretKey: KEY,
        environment: "staging",
        release: "api@2.3.0",
      },
    );
    expect(result).toEqual({ stored: 2, tooOld: 1, ignored: 0 });
    expect(requests).toHaveLength(1);
    const [request] = requests;
    expect(request?.method).toBe("POST");
    expect(request?.url).toBe("/api/server-events");
    expect(request?.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(request?.headers["content-type"]).toBe("application/json");
    const second = eventsOf(request)[1];
    expect(bodyOf(request)).toEqual({
      v: 1,
      environment: "staging",
      release: "api@2.3.0",
      events: [
        {
          id: ID,
          name: "subscription_started",
          occurredAt: 1_796_457_690_086,
          userId: "42",
          path: "/checkout",
          properties: { plan: "team", seats: 5, trial: false, coupon: null },
        },
        { id: second?.id, name: "invoice_paid", occurredAt: 1_796_457_690_000, userId: "7" },
      ],
    });
  });

  test("an event alone is a batch of one, without the environment and the release", async () => {
    const before = Date.now();
    await send({ name: "signed_up", userId: "  42\t" });
    const after = Date.now();
    const body = bodyOf(requests[0]);
    expect(Object.keys(body)).toEqual(["v", "events"]);
    const [sent] = eventsOf(requests[0]);
    expect(Object.keys(sent ?? {})).toEqual(["id", "name", "occurredAt", "userId"]);
    expect(sent?.userId).toBe("42");
    expect(sent?.id).toMatch(UUID_V4);
    expect(sent?.occurredAt).toBeGreaterThanOrEqual(before);
    expect(sent?.occurredAt).toBeLessThanOrEqual(after);
  });

  test("gives each event an ID of its own", async () => {
    await send([event, event, event]);
    const ids = eventsOf(requests[0]).map((sent) => sent.id);
    expect(new Set(ids).size).toBe(3);
  });

  test("sends a path as it is given", async () => {
    await send({ ...event, path: "/search?q=secret#top" });
    expect(eventsOf(requests[0])[0]?.path).toBe("/search?q=secret#top");
  });

  test("sends the secret key only in the Authorization header", async () => {
    await send(event);
    const [request] = requests;
    expect(request?.body).not.toContain(KEY.slice(3));
    expect(request?.url).not.toContain(KEY.slice(3));
    for (const [name, value] of Object.entries(request?.headers ?? {})) {
      if (name !== "authorization") expect(String(value)).not.toContain(KEY.slice(3));
    }
  });

  test("reads the host and the key from the environment", async () => {
    vi.stubEnv("OTTERTRAIL_HOST", origin);
    vi.stubEnv("OTTERTRAIL_SECRET_KEY", KEY);
    await expect(track(event)).resolves.toEqual({ stored: 1, tooOld: 0, ignored: 0 });
    expect(requests[0]?.headers.authorization).toBe(`Bearer ${KEY}`);
  });

  test("options win over the environment", async () => {
    vi.stubEnv("OTTERTRAIL_HOST", "https://other.ottertrail.app");
    vi.stubEnv("OTTERTRAIL_SECRET_KEY", `sk_${"f".repeat(64)}`);
    await track(event, { host: origin, secretKey: KEY });
    expect(requests[0]?.headers.authorization).toBe(`Bearer ${KEY}`);
  });
});

describe("retries", () => {
  test("waits for Retry-After, and sends the same body again", async () => {
    answer(
      json(503, { error: "unavailable", message: "Send them again." }, { "retry-after": "5" }),
      accepted(),
    );
    await expect(send([event, event])).resolves.toEqual({ stored: 1, tooOld: 0, ignored: 0 });
    expect(waits).toEqual([5000]);
    expect(requests).toHaveLength(2);
    expect(requests[1]?.body).toBe(requests[0]?.body);
    expect(eventsOf(requests[1]).map((sent) => sent.id)).toEqual(
      eventsOf(requests[0]).map((sent) => sent.id),
    );
  });

  test("waits 1 second, then 2, without Retry-After", async () => {
    answer(json(429, { error: "too_many" }), json(429, { error: "too_many" }), accepted());
    await send(event);
    expect(waits).toEqual([1000, 2000]);
    expect(requests).toHaveLength(3);
  });

  test("waits at most 30 seconds", async () => {
    answer(json(429, { error: "too_many" }, { "retry-after": "120" }), accepted());
    await send(event);
    expect(waits).toEqual([30_000]);
  });

  test("gives up after 3 attempts, with the last answer", async () => {
    answer(
      json(
        503,
        { error: "unavailable", message: "The events could not be saved. Send them again." },
        { "retry-after": "1" },
      ),
    );
    const error = await ottertrailError(send(event));
    expect(requests).toHaveLength(3);
    expect(waits).toEqual([1000, 1000]);
    expect(error.status).toBe(503);
    expect(error.code).toBe("unavailable");
    expect(error.serverMessage).toBe("The events could not be saved. Send them again.");
    expect(error.message).toBe(
      "Ottertrail: The events could not be saved. Send them again. (503 unavailable)",
    );
  });

  test("retries a network error, then fails with its cause", async () => {
    await close();
    const error = await ottertrailError(send(event));
    expect(waits).toEqual([1000, 2000]);
    expect(error.status).toBeUndefined();
    expect(error.code).toBeUndefined();
    expect(error.message).toMatch(/^Ottertrail: could not reach the instance: /);
    expect(error.cause).toBeInstanceOf(Error);
    expect(error.message).not.toContain(KEY.slice(3));
  });

  test("each attempt has its own timeout", async () => {
    answer(() => {
      // Never answers.
    });
    const error = await ottertrailError(send(event, { timeout: 50 }));
    expect(requests).toHaveLength(3);
    expect(waits).toEqual([1000, 2000]);
    expect(error.message).toBe(
      "Ottertrail: could not reach the instance: the instance did not answer in time.",
    );
  });

  test("an answer after a timeout's retry counts", async () => {
    answer(() => {
      // Never answers.
    }, accepted());
    await expect(send(event, { timeout: 50 })).resolves.toEqual({
      stored: 1,
      tooOld: 0,
      ignored: 0,
    });
    expect(requests[1]?.body).toBe(requests[0]?.body);
  });
});

describe("refusals", () => {
  test.each([
    [400, "bad_event", "An event has properties that it cannot have."],
    [
      401,
      "unknown_key",
      "No project has this key. Copy the secret key from the project's settings.",
    ],
    [401, "bad_key", "Send the project's secret key."],
    [403, "refused", "The events cannot be saved."],
    [413, "Payload Too Large", "Request body is too large"],
  ])("%i %s is not retried", async (status, code, message) => {
    answer(json(status, { error: code, message }));
    const error = await ottertrailError(send(event));
    expect(requests).toHaveLength(1);
    expect(waits).toEqual([]);
    expect(error.name).toBe("OttertrailError");
    expect(error.status).toBe(status);
    expect(error.code).toBe(code);
    expect(error.serverMessage).toBe(message);
    expect(error.message).toBe(`Ottertrail: ${message} (${status} ${code})`);
    expect(`${error.message}${error.stack}`).not.toContain(KEY.slice(3));
  });

  test("an answer that is not JSON", async () => {
    answer((response) => {
      response.writeHead(502, { "content-type": "text/html" });
      response.end("<h1>Bad gateway</h1>");
    });
    const error = await ottertrailError(send(event));
    expect(requests).toHaveLength(1);
    expect(error.status).toBe(502);
    expect(error.code).toBeUndefined();
    expect(error.serverMessage).toBeUndefined();
    expect(error.message).toBe("Ottertrail: the instance answered 502. (502)");
  });

  test("does not follow a redirect", async () => {
    answer((response) => {
      response.writeHead(307, { location: "https://example.com/api/server-events" });
      response.end();
    });
    const error = await ottertrailError(send(event));
    expect(requests).toHaveLength(1);
    expect(error.status).toBe(307);
    expect(error.message).toMatch(/a redirect, which track\(\) does not follow/);
  });

  test("a 202 whose counts cannot be read", async () => {
    answer(json(202, { stored: "1" }));
    const error = await ottertrailError(send(event));
    expect(requests).toHaveLength(1);
    expect(error.status).toBe(202);
    expect(error.message).toBe(
      "Ottertrail: the instance answered 202, but its answer could not be read.",
    );
  });
});

describe("checks, before anything is sent", () => {
  const named = (name: unknown) => ({ ...event, name });
  const withProperties = (properties: unknown) => ({ ...event, properties });

  const refused: [string, unknown, TrackOptions, RegExp][] = [
    ["no events", [], {}, /^Ottertrail: send 1 to 50 events at a time\.$/],
    ["51 events", Array.from({ length: 51 }, () => event), {}, /send 1 to 50 events/],
    ["an event that is not an object", "signed_up", {}, /an event must be an object/],
    ["null", null, {}, /an event must be an object/],
    [
      "an event in a list",
      [event, { name: "x" }],
      {},
      /^Ottertrail: events\[1\]: the user ID must be a string or a number\.$/,
    ],
    ["no name", { userId: "42" }, {}, /the event's name must be a string/],
    ["an empty name", named(""), {}, /name must be 1 to 200 characters/],
    ["a name of 201 characters", named("a".repeat(201)), {}, /name must be 1 to 200 characters/],
    ["a name with a line break", named("a\nb"), {}, /name must not contain control characters/],
    [
      "a name with an unpaired surrogate",
      named("a\ud83d"),
      {},
      /name must not contain control characters/,
    ],
    ...[
      "pageview",
      "engagement",
      "experiment",
      "error",
      "outbound_link",
      "file_download",
      "not_found",
      "vitals",
    ].map((name): [string, unknown, TrackOptions, RegExp] => [
      `the tracker's name ${name}`,
      named(name),
      {},
      /a name of the tracker's own events/,
    ]),
    ["no user ID", { name: "x" }, {}, /the user ID must be a string or a number/],
    [
      "an empty user ID",
      { ...event, userId: "  " },
      {},
      /user ID must be 1 to 200 characters after trimming/,
    ],
    [
      "a user ID of 201 characters",
      { ...event, userId: "a".repeat(201) },
      {},
      /1 to 200 characters/,
    ],
    [
      "a user ID on two lines",
      { ...event, userId: "a\nb" },
      {},
      /user ID must not contain control characters/,
    ],
    ["a user ID that is not a safe integer", { ...event, userId: 2 ** 53 }, {}, /safe integer/],
    ["a user ID that is a boolean", { ...event, userId: true }, {}, /string or a number/],
    ["properties that are a list", withProperties(["a"]), {}, /properties must be a plain object/],
    [
      "properties that are a Map",
      withProperties(new Map()),
      {},
      /properties must be a plain object/,
    ],
    ["properties that are null", withProperties(null), {}, /properties must be a plain object/],
    [
      "31 properties",
      withProperties(
        Object.fromEntries(Array.from({ length: 31 }, (_, index) => [`p${index}`, index])),
      ),
      {},
      /at most 30 properties/,
    ],
    [
      "an empty property name",
      withProperties({ "": 1 }),
      {},
      /a property's name must be 1 to 100 characters/,
    ],
    [
      "a property name of 101 characters",
      withProperties({ ["a".repeat(101)]: 1 }),
      {},
      /property's name/,
    ],
    ["a property name with NUL", withProperties({ "a\0": 1 }), {}, /property's name/],
    [
      "a text of 501 characters",
      withProperties({ plan: "a".repeat(501) }),
      {},
      /the property "plan" must have at most 500 characters/,
    ],
    [
      "a text with NUL",
      withProperties({ plan: "a\0" }),
      {},
      /the property "plan" must have at most 500/,
    ],
    [
      "a text with an unpaired surrogate",
      withProperties({ plan: "\udca6" }),
      {},
      /the property "plan"/,
    ],
    [
      "a nested object",
      withProperties({ plan: { name: "team" } }),
      {},
      /the property "plan" must be a string, a finite number/,
    ],
    ["a list", withProperties({ plan: ["team"] }), {}, /must be a string, a finite number/],
    [
      "NaN",
      withProperties({ seats: Number.NaN }),
      {},
      /the property "seats" must be a string, a finite number/,
    ],
    ["Infinity", withProperties({ seats: Number.POSITIVE_INFINITY }), {}, /finite number/],
    ["undefined", withProperties({ seats: undefined }), {}, /finite number/],
    ["a bigint", withProperties({ seats: 5n }), {}, /finite number/],
    [
      "properties over 8 KB",
      withProperties(
        Object.fromEntries(
          Array.from({ length: 17 }, (_, index) => [`p${index}`, "a".repeat(500)]),
        ),
      ),
      {},
      /properties must be at most 8 KB as JSON/,
    ],
    [
      "a path without a slash",
      { ...event, path: "checkout" },
      {},
      /the path must start with one \//,
    ],
    [
      "a path with two slashes",
      { ...event, path: "//evil.example/x" },
      {},
      /the path must start with one \//,
    ],
    [
      "a path with a backslash",
      { ...event, path: "/\\evil.example" },
      {},
      /the path must start with one \//,
    ],
    ["an empty path", { ...event, path: "" }, {}, /the path must start/],
    [
      "a path of 2,049 characters",
      { ...event, path: `/${"a".repeat(2048)}` },
      {},
      /at most 2,048 characters/,
    ],
    ["a path with a line break", { ...event, path: "/a\nb" }, {}, /without control characters/],
    [
      "a path that is too long once encoded",
      { ...event, path: `/${"é".repeat(1000)}` },
      {},
      /once it is encoded for a URL/,
    ],
    ["a path that is not a string", { ...event, path: 1 }, {}, /the path must start/],
    [
      "an invalid Date",
      { ...event, occurredAt: new Date(Number.NaN) },
      {},
      /occurredAt must be a valid Date/,
    ],
    ["a time with a fraction", { ...event, occurredAt: 1.5 }, {}, /whole number of milliseconds/],
    ["a time before 1970", { ...event, occurredAt: -1 }, {}, /occurredAt/],
    ["a time in text", { ...event, occurredAt: "2026-12-05" }, {}, /occurredAt/],
    ["an ID that is not a UUID", { ...event, id: "1" }, {}, /the event's id must be a UUID/],
    [
      "no host",
      event,
      { host: "" },
      /no instance address\. Pass host to track\(\), or set OTTERTRAIL_HOST/,
    ],
    [
      "a host that is not a URL",
      event,
      { host: "name.ottertrail.app" },
      /^Ottertrail: host is not a URL\./,
    ],
    [
      "a host over http",
      event,
      { host: "http://name.ottertrail.app" },
      /host must start with https:\/\//,
    ],
    [
      "a host with a path",
      event,
      { host: "https://name.ottertrail.app/api" },
      /host must have no path/,
    ],
    [
      "a host with a password",
      event,
      { host: "https://a:b@name.ottertrail.app" },
      /host must not have a user name/,
    ],
    [
      "no secret key",
      event,
      { secretKey: "" },
      /no secret key\. Pass secretKey to track\(\), or set OTTERTRAIL_SECRET_KEY\./,
    ],
    [
      "a secret key that is not valid",
      event,
      { secretKey: `sk_${"G".repeat(64)}` },
      /the secret key is not valid/,
    ],
    ["an empty environment", event, { environment: "" }, /the environment must be 1 to 64/],
    [
      "an environment of 65 characters",
      event,
      { environment: "a".repeat(65) },
      /the environment must be/,
    ],
    [
      "an environment that starts with a dot",
      event,
      { environment: ".prod" },
      /the environment must be/,
    ],
    ["an environment with a space", event, { environment: "my prod" }, /the environment must be/],
    ["an empty release", event, { release: "" }, /the release must be 1 to 200 characters/],
    ["a release with a space", event, { release: "1 2" }, /the release must be/],
    ["a release of 201 characters", event, { release: "a".repeat(201) }, /the release must be/],
    [
      "a timeout of 0",
      event,
      { timeout: 0 },
      /timeout must be a whole number of milliseconds, from 1 to 2,147,483,647/,
    ],
    ["a timeout with a fraction", event, { timeout: 1.5 }, /timeout must be/],
    ["a timeout too long for a timer", event, { timeout: 2 ** 31 }, /timeout must be/],
  ];

  test.each(refused)("%s", async (_case, events, options, message) => {
    const error = await typeError(send(events, options));
    expect(error.message).toMatch(message);
    expect(error.message).toMatch(/^Ottertrail: /);
    expect(requests).toHaveLength(0);
  });

  test("the host and the key are read from the environment only when not given", async () => {
    vi.stubEnv("OTTERTRAIL_HOST", undefined);
    vi.stubEnv("OTTERTRAIL_SECRET_KEY", undefined);
    await expect(track(event, { secretKey: KEY })).rejects.toThrow(/no instance address/);
    await expect(track(event, { host: origin })).rejects.toThrow(/no secret key/);
    vi.stubEnv("OTTERTRAIL_HOST", "ftp://name.ottertrail.app");
    await expect(track(event, { secretKey: KEY })).rejects.toThrow(
      /^Ottertrail: OTTERTRAIL_HOST must start with https:\/\//,
    );
    expect(requests).toHaveLength(0);
  });

  test("never prints a key that is not valid", async () => {
    const key = `sk_${"g".repeat(64)}`;
    const error = await typeError(send(event, { secretKey: key }));
    expect(String(error)).not.toContain(key);
    expect(error.stack).not.toContain(key);
  });

  test("accepts the limits", async () => {
    await send(
      Array.from({ length: 50 }, () => ({
        name: "a".repeat(200),
        userId: "u".repeat(200),
        path: `/${"p".repeat(2047)}`,
        properties: Object.fromEntries(
          Array.from({ length: 30 }, (__, key) => [String(key).padStart(100, "k"), key]),
        ),
        occurredAt: 0,
      })),
      { environment: `a${"-".repeat(63)}`, release: "r".repeat(200), timeout: 2_147_483_647 },
    );
    expect(eventsOf(requests[0])).toHaveLength(50);
  });

  test("counts an emoji in a name as one character", async () => {
    await send(named("🦦".repeat(200)));
    expect(requests).toHaveLength(1);
  });
});
