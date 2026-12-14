import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { inspect } from "node:util";

import { afterEach, beforeEach, describe, expect, test, vi } from "vite-plus/test";

import { clientWith } from "../src/api/client.ts";
import {
  Ottertrail,
  OttertrailError,
  OttertrailNetworkError,
  type OttertrailOptions,
} from "../src/index.ts";

const KEY = `otk_${"0123456789abcdef".repeat(4)}`;
const SECRET = KEY.slice(4);
const PROJECT = "6f1c2a4e-8b3d-4e5f-9a7b-1c2d3e4f5a6b";
const GOAL = { name: "Signed up", step: { type: "page", path: "/welcome" } } as const;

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

const never: Handler = () => {
  // Never answers.
};

beforeEach(async () => {
  requests = [];
  waits = [];
  handlers = [json(200, { projects: [] })];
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

const client = (options: OttertrailOptions = {}) =>
  clientWith({ host: origin, apiKey: KEY, ...options }, sleep);

async function failure(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("Expected it to fail.");
}

async function ottertrailError(promise: Promise<unknown>): Promise<OttertrailError> {
  const error = await failure(promise);
  if (!(error instanceof OttertrailError))
    throw new Error(`Expected an OttertrailError: ${String(error)}`);
  expect(`${error.message}${error.stack}${inspect(error)}`).not.toContain(SECRET);
  return error;
}

async function networkError(promise: Promise<unknown>): Promise<OttertrailNetworkError> {
  const error = await ottertrailError(promise);
  if (!(error instanceof OttertrailNetworkError))
    throw new Error(`Expected an OttertrailNetworkError: ${String(error)}`);
  return error;
}

function typeError(run: () => unknown): TypeError {
  try {
    run();
  } catch (error) {
    if (!(error instanceof TypeError))
      throw new Error(`Expected a TypeError: ${String(error)}`, { cause: error });
    expect(error.message).not.toContain(SECRET);
    return error;
  }
  throw new Error("Expected it to throw.");
}

describe("the request", () => {
  test("sends the key in the Authorization header, and returns the answer", async () => {
    answer(json(200, { projects: [{ id: PROJECT, name: "Shop" }] }));
    await expect(client().listProjects()).resolves.toEqual({
      projects: [{ id: PROJECT, name: "Shop" }],
    });
    const [request] = requests;
    expect(request?.method).toBe("GET");
    expect(request?.url).toBe("/api/v1/projects");
    expect(request?.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(request?.headers.accept).toBe("application/json");
    expect(request?.headers["content-type"]).toBeUndefined();
    expect(request?.body).toBe("");
  });

  test("sends the key only in the Authorization header", async () => {
    await client().webAnalytics(PROJECT, { period: "30d", country: "MY" });
    const [request] = requests;
    expect(request?.url).not.toContain(SECRET);
    for (const [name, value] of Object.entries(request?.headers ?? {})) {
      if (name !== "authorization") expect(String(value)).not.toContain(SECRET);
    }
  });

  test("puts the path's parameters in the path, encoded", async () => {
    await client().service(PROJECT, "api/v2 checkout?");
    expect(requests[0]?.url).toBe(`/api/v1/projects/${PROJECT}/services/api%2Fv2%20checkout%3F`);
  });

  test("sends the query, with a list as a repeated parameter", async () => {
    await client().webAnalytics(PROJECT, {
      period: "custom",
      from: "2026-11-01",
      to: "2026-11-30",
      country: ["MY", "SG"],
      "page.contains": "/products",
      environment: undefined,
    });
    expect(requests[0]?.url).toBe(
      `/api/v1/projects/${PROJECT}/report?period=custom&from=2026-11-01&to=2026-11-30&country=MY&country=SG&page.contains=%2Fproducts`,
    );
  });

  test("sends numbers and booleans in the query as text", async () => {
    await client().searchLogs(PROJECT, { page: 2, at: 1_796_457_690_086 });
    expect(requests[0]?.url).toBe(`/api/v1/projects/${PROJECT}/logs?page=2&at=1796457690086`);
  });

  test("sends a body as JSON", async () => {
    answer(json(201, { project: { id: PROJECT } }));
    const body = { name: "Blog", timeZone: "Europe/Berlin", hostnames: ["blog.example"] };
    await expect(client().createProject(body)).resolves.toEqual({ project: { id: PROJECT } });
    const [request] = requests;
    expect(request?.method).toBe("POST");
    expect(request?.url).toBe("/api/v1/projects");
    expect(request?.headers["content-type"]).toBe("application/json");
    expect(JSON.parse(request?.body ?? "")).toEqual(body);
  });

  test("sends PATCH and PUT with their bodies", async () => {
    await client().renameProject(PROJECT, { name: "Store" });
    await client().assignError(PROJECT, `1-${"a".repeat(20)}`, { memberId: null });
    expect(requests.map((request) => [request.method, request.body])).toEqual([
      ["PATCH", '{"name":"Store"}'],
      ["PUT", '{"memberId":null}'],
    ]);
  });

  test("keeps fields that it does not know", async () => {
    answer(json(200, { projects: [], addedLater: { nested: [1, "two", null] } }));
    await expect(client().listProjects()).resolves.toEqual({
      projects: [],
      addedLater: { nested: [1, "two", null] },
    });
  });
});

describe("checks, before anything is sent", () => {
  test.each([
    [
      "a missing key",
      {},
      /^Ottertrail: no API key\. Pass apiKey to new Ottertrail\(\), or set OTTERTRAIL_API_KEY\./,
    ],
    ["an empty key", { apiKey: "" }, /no API key/],
    ["a project's secret key", { apiKey: `sk_${"a".repeat(64)}` }, /the API key is not valid/],
    ["an upper-case key", { apiKey: KEY.toUpperCase().replace("OTK_", "otk_") }, /not valid/],
    ["a short key", { apiKey: KEY.slice(0, -1) }, /not valid/],
    ["a key with a line break", { apiKey: `${KEY}\n` }, /not valid/],
  ])("refuses %s", (_, options: OttertrailOptions, message) => {
    vi.stubEnv("OTTERTRAIL_API_KEY", "");
    const error = typeError(() => new Ottertrail({ host: origin, ...options }));
    expect(error.message).toMatch(message);
  });

  test("a wrong key's message does not hold the key", () => {
    const wrong = `otk_${"A".repeat(64)}`;
    const error = typeError(() => new Ottertrail({ host: origin, apiKey: wrong }));
    expect(error.message).not.toContain("A".repeat(16));
  });

  test.each([
    [
      "no address",
      undefined,
      /no instance address\. Pass host to new Ottertrail\(\), or set OTTERTRAIL_HOST/,
    ],
    ["http for another host", "http://name.ottertrail.app", /must start with https:\/\//],
    ["a path", "https://name.ottertrail.app/api", /must have no path/],
    ["a user name", "https://me@name.ottertrail.app", /must not have a user name/],
  ])("refuses %s", (_, host, message) => {
    vi.stubEnv("OTTERTRAIL_HOST", "");
    expect(typeError(() => new Ottertrail({ host, apiKey: KEY })).message).toMatch(message);
  });

  test("refuses a timeout that is not a whole number of milliseconds", () => {
    expect(typeError(() => client({ timeout: 0 })).message).toMatch(/timeout must be/);
  });

  test.each([
    ["an empty path parameter", ""],
    ["a dot", "."],
    ["two dots", ".."],
  ])("refuses %s", async (_, value) => {
    await expect(client().service(PROJECT, value)).rejects.toThrow(TypeError);
    expect(requests).toHaveLength(0);
  });

  test("refuses a missing body", async () => {
    const send = Reflect.get(Ottertrail.prototype, "createProject");
    if (typeof send !== "function") throw new Error("No createProject.");
    await expect(Reflect.apply(send, client(), [])).rejects.toThrow(
      /the body must be a plain object/,
    );
    expect(requests).toHaveLength(0);
  });

  test("refuses a query value that is an object", async () => {
    const query: unknown = { period: { from: "a" } };
    // @ts-expect-error The types refuse it too.
    await expect(client().webAnalytics(PROJECT, query)).rejects.toThrow(
      /query parameter "period" must be a string/,
    );
    expect(requests).toHaveLength(0);
  });
});

describe("the defaults", () => {
  test("reads the host and the key from the environment", async () => {
    vi.stubEnv("OTTERTRAIL_HOST", origin);
    vi.stubEnv("OTTERTRAIL_API_KEY", KEY);
    await new Ottertrail().listProjects();
    expect(requests[0]?.headers.authorization).toBe(`Bearer ${KEY}`);
  });

  test("options win over the environment", async () => {
    vi.stubEnv("OTTERTRAIL_HOST", "https://other.ottertrail.app");
    vi.stubEnv("OTTERTRAIL_API_KEY", `otk_${"f".repeat(64)}`);
    await new Ottertrail({ host: origin, apiKey: KEY }).listProjects();
    expect(requests[0]?.headers.authorization).toBe(`Bearer ${KEY}`);
  });

  test("the client does not show its key", () => {
    const shown = new Ottertrail({ host: origin, apiKey: KEY });
    expect(inspect(shown, { depth: 5, showHidden: true })).not.toContain(SECRET);
    expect(JSON.stringify(shown)).not.toContain(SECRET);
    expect(Object.values(shown).map(String).join()).not.toContain(SECRET);
  });
});

describe("refusals", () => {
  test.each([
    [400, "bad_request", "querystring/period must be equal to one of the allowed values"],
    [401, "invalid_key", "The key is unknown, ended, or revoked."],
    [403, "read_only", "This key reads only."],
    [404, "no_such_project", "Project not found. Refresh the page to see your projects."],
  ])("%i %s is not retried", async (status, code, message) => {
    answer(json(status, { error: code, message }));
    const error = await ottertrailError(client().listProjects());
    expect(error).not.toBeInstanceOf(OttertrailNetworkError);
    expect(requests).toHaveLength(1);
    expect(waits).toEqual([]);
    expect(error.name).toBe("OttertrailError");
    expect(error.status).toBe(status);
    expect(error.code).toBe(code);
    expect(error.serverMessage).toBe(message);
    expect(error.message).toBe(`Ottertrail: ${message} (${status} ${code})`);
  });

  test("an answer that is not JSON", async () => {
    answer((response) => {
      response.writeHead(500, { "content-type": "text/html" });
      response.end("<h1>Error</h1>");
    });
    const error = await ottertrailError(client().listProjects());
    expect(error.status).toBe(500);
    expect(error.code).toBeUndefined();
    expect(error.message).toBe("Ottertrail: the instance answered 500. (500)");
  });

  test("a 200 that is not a JSON object", async () => {
    answer(json(200, [1, 2]));
    const error = await ottertrailError(client().listProjects());
    expect(error.status).toBe(200);
    expect(error.message).toBe(
      "Ottertrail: the instance answered 200, but its answer is not a JSON object.",
    );
  });

  test("does not follow a redirect, and names where it goes", async () => {
    answer((response) => {
      response.writeHead(307, { location: "https://analytics.example.com/api/v1/projects" });
      response.end();
    });
    const error = await ottertrailError(client().listProjects());
    expect(requests).toHaveLength(1);
    expect(error.status).toBe(307);
    expect(error.message).toMatch(/a redirect, which the API client does not follow/);
    expect(error.message).toMatch(
      /The instance redirects to https:\/\/analytics\.example\.com: use it as the host\.$/,
    );
  });
});

describe("retries", () => {
  test.each([429, 502, 503, 504])("GET after %i, with Retry-After", async (status) => {
    answer(
      json(status, { error: "busy", message: "Try again." }, { "retry-after": "5" }),
      json(200, { ok: true }),
    );
    await expect(client().listProjects()).resolves.toEqual({ ok: true });
    expect(requests).toHaveLength(2);
    expect(waits).toEqual([5000]);
  });

  test("waits 1 second, then 2, without Retry-After", async () => {
    answer(json(503, { error: "unavailable" }), json(503, { error: "unavailable" }), json(200, {}));
    await client().listProjects();
    expect(waits).toEqual([1000, 2000]);
    expect(requests).toHaveLength(3);
  });

  test("waits at most 30 seconds", async () => {
    answer(json(429, { error: "too_many_requests" }, { "retry-after": "3600" }), json(200, {}));
    await client().listProjects();
    expect(waits).toEqual([30_000]);
  });

  test("gives up after 3 attempts, with the last answer", async () => {
    answer(
      json(
        429,
        { error: "too_many_requests", message: "Too many requests." },
        { "retry-after": "1" },
      ),
    );
    const error = await ottertrailError(client().listProjects());
    expect(requests).toHaveLength(3);
    expect(waits).toEqual([1000, 1000]);
    expect(error.status).toBe(429);
    expect(error.code).toBe("too_many_requests");
  });

  test("PATCH and PUT after 503, with the same body", async () => {
    answer(json(503, { error: "unavailable" }), json(200, {}));
    await client().renameProject(PROJECT, { name: "Store" });
    answer(json(503, { error: "unavailable" }), json(200, {}));
    await client().assignError(PROJECT, `1-${"a".repeat(20)}`, { memberId: null });
    expect(requests.map((request) => `${request.method} ${request.body}`)).toEqual([
      'PATCH {"name":"Store"}',
      'PATCH {"name":"Store"}',
      'PUT {"memberId":null}',
      'PUT {"memberId":null}',
    ]);
  });

  test("POST after 429", async () => {
    answer(
      json(429, { error: "too_many_requests" }, { "retry-after": "2" }),
      json(201, { goal: {} }),
    );
    await client().createGoal(PROJECT, GOAL);
    expect(requests).toHaveLength(2);
    expect(requests[1]?.body).toBe(requests[0]?.body);
    expect(waits).toEqual([2000]);
  });

  test.each([502, 503, 504])("not POST after %i", async (status) => {
    answer(json(status, { error: "unavailable" }));
    const error = await ottertrailError(client().createGoal(PROJECT, GOAL));
    expect(requests).toHaveLength(1);
    expect(error.status).toBe(status);
  });

  test("GET after a network failure, then fails with its cause", async () => {
    await close();
    const error = await networkError(client().listProjects());
    expect(waits).toEqual([1000, 2000]);
    expect(error.name).toBe("OttertrailNetworkError");
    expect(error.status).toBeUndefined();
    expect(error.code).toBeUndefined();
    expect(error.timedOut).toBe(false);
    expect(error.message).toMatch(/^Ottertrail: could not reach the instance: /);
    expect(error.cause).toBeInstanceOf(Error);
  });

  test("not POST after a network failure", async () => {
    await close();
    await networkError(client().createGoal(PROJECT, GOAL));
    expect(waits).toEqual([]);
  });

  test("each attempt has its own timeout", async () => {
    answer(never);
    const error = await networkError(client({ timeout: 50 }).listProjects());
    expect(requests).toHaveLength(3);
    expect(waits).toEqual([1000, 2000]);
    expect(error.timedOut).toBe(true);
    expect(error.message).toBe(
      "Ottertrail: could not reach the instance: the instance did not answer in time.",
    );
  });

  test("an answer after a timeout's retry counts", async () => {
    answer(never, json(200, { projects: [] }));
    await expect(client({ timeout: 50 }).listProjects()).resolves.toEqual({ projects: [] });
    expect(requests).toHaveLength(2);
  });

  test("not POST after a timeout", async () => {
    answer(never);
    const error = await networkError(client({ timeout: 50 }).createGoal(PROJECT, GOAL));
    expect(requests).toHaveLength(1);
    expect(error.timedOut).toBe(true);
  });
});
