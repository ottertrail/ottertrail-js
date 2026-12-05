import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import { gzip as gzipCallback } from "node:zlib";

import type { MapFile } from "./find.ts";
import { parseOrigin } from "./options.ts";

const gzip = promisify(gzipCallback);

/** The instance refuses a map larger than this once unpacked. */
export const MAX_MAP_BYTES = 25 * 1024 * 1024;
const MAX_RETRIES = 4;
const MAX_REDIRECTS = 5;
const MAX_WAIT_MS = 120_000;
const REQUEST_TIMEOUT_MS = 300_000;
/** Answers that may pass: rate limits, and a server or a proxy that cannot answer for now. */
const RETRY_STATUSES = new Set([429, 502, 503, 504]);
/**
 * A wrong key, an instance that takes no uploads, or a cap that the maps do not fit in: every other
 * upload would fail the same way.
 */
const STOP_STATUSES = new Set([401, 403, 409]);

/** One release whose maps the instance deleted to make room. */
export interface Deleted {
  project: string;
  release: string;
  maps: number;
  bytes: number;
}

export type Outcome =
  | { status: "stored" | "replaced"; deleted: Deleted[] }
  | { status: "failed"; message: string; stop: boolean };

export interface Context {
  origin: string;
  release: string;
  secretKey: string;
  sleep: (milliseconds: number) => Promise<void>;
  /** Called when the instance sends the upload to another address. */
  onRedirect: (from: string, to: string) => void;
}

/** Retry-After in milliseconds, from seconds or an HTTP date. Null when it has none. */
export function parseRetryAfter(value: string | null, now = Date.now()): number | null {
  if (value === null) return null;
  const text = value.trim();
  let milliseconds: number;
  if (/^\d+$/.test(text)) milliseconds = Number(text) * 1000;
  else {
    const date = Date.parse(text);
    if (Number.isNaN(date)) return null;
    milliseconds = date - now;
  }
  return Math.min(Math.max(milliseconds, 0), MAX_WAIT_MS);
}

/** 1, 2, 4, then 8 seconds: the wait before retry `retry` (from 0) when the instance gave none. */
const backoff = (retry: number) => 1000 * 2 ** retry;

function readDeleted(value: unknown): Deleted[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item: unknown): Deleted[] => {
    if (typeof item !== "object" || item === null) return [];
    const [project, release, maps, bytes] = ["project", "release", "maps", "bytes"].map(
      (key): unknown => Reflect.get(item, key),
    );
    if (typeof release !== "string") return [];
    return [
      {
        project: typeof project === "string" ? project : "",
        release,
        maps: typeof maps === "number" ? maps : 0,
        bytes: typeof bytes === "number" ? bytes : 0,
      },
    ];
  });
}

async function readJson(response: Response): Promise<object> {
  const text = await response.text().catch(() => "");
  try {
    const body: unknown = JSON.parse(text);
    if (typeof body === "object" && body !== null) return body;
  } catch {
    // A proxy can answer with a page that is not JSON.
  }
  return {};
}

function refusal(status: number, body: object): string {
  const text: unknown = Reflect.get(body, "message");
  const message = typeof text === "string" && text !== "" ? text : null;
  return message === null ? `the instance answered ${status}.` : `${message} (${status})`;
}

/** A redirect that the upload must not follow. Every other upload would get it too. */
class RedirectError extends Error {}

function networkMessage(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  if (error.name === "TimeoutError") return "the instance did not answer in time";
  return error.cause instanceof Error ? `${error.message} (${error.cause.message})` : error.message;
}

/**
 * Sends one request, and follows the 307 and 308 redirects itself: fetch drops the Authorization
 * header on a redirect to another origin, which an instance on its customer's own domain answers.
 */
async function put(url: URL, body: Uint8Array, context: Context): Promise<Response> {
  let target = url;
  for (let redirects = 0; ; redirects++) {
    const response = await fetch(target, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${context.secretKey}`,
        "content-type": "application/json",
        "content-encoding": "gzip",
      },
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (response.status !== 307 && response.status !== 308) return response;
    const location = response.headers.get("location");
    await response.body?.cancel();
    if (location === null) {
      throw new RedirectError(`the instance answered ${response.status} without an address.`);
    }
    if (redirects === MAX_REDIRECTS)
      throw new RedirectError("the instance redirected too many times.");
    const next = new URL(location, target);
    const origin = parseOrigin(next.origin);
    // The key goes with the upload, so it only follows to an address that --host could be.
    if ("problem" in origin || next.username !== "" || next.password !== "") {
      throw new RedirectError(
        `refused the redirect to ${next.origin}. Use HTTPS without a user name or password. HTTP is allowed only for localhost.`,
      );
    }
    if (next.origin !== target.origin) context.onRedirect(target.origin, next.origin);
    target = next;
  }
}

/** Uploads one map, gzip-compressed, with the retries of the contract. */
export async function uploadMap(map: MapFile, context: Context): Promise<Outcome> {
  const raw = await readFile(map.file);
  if (raw.length > MAX_MAP_BYTES) {
    return {
      status: "failed",
      message: "the source map is larger than the 25 MiB limit.",
      stop: false,
    };
  }
  const body = await gzip(raw);
  const url = new URL("/api/source-maps", context.origin);
  url.searchParams.set("release", context.release);
  url.searchParams.set("path", map.path);

  let retries = 0;
  let retriedTimeout = false;
  for (;;) {
    let response: Response;
    try {
      response = await put(url, body, context);
    } catch (error) {
      if (error instanceof RedirectError)
        return { status: "failed", message: error.message, stop: true };
      if (retries < MAX_RETRIES) {
        await context.sleep(backoff(retries++));
        continue;
      }
      return {
        status: "failed",
        message: `could not reach the instance: ${networkMessage(error)}.`,
        stop: false,
      };
    }

    const json = await readJson(response);
    if (response.status === 201 || response.status === 200) {
      return {
        status: response.status === 201 ? "stored" : "replaced",
        deleted: readDeleted(Reflect.get(json, "deleted")),
      };
    }
    if (RETRY_STATUSES.has(response.status) && retries < MAX_RETRIES) {
      const asked =
        response.status === 429 || response.status === 503
          ? parseRetryAfter(response.headers.get("retry-after"))
          : null;
      await context.sleep(asked ?? backoff(retries));
      retries++;
      continue;
    }
    // 408: the upload took longer than the instance allows. It is tried once more.
    if (response.status === 408 && !retriedTimeout) {
      retriedTimeout = true;
      continue;
    }
    return {
      status: "failed",
      message: refusal(response.status, json),
      stop: STOP_STATUSES.has(response.status),
    };
  }
}
