import { OttertrailError } from "./errors.ts";

/** The variable that the instance's address is read from. */
export const HOST_VARIABLE = "OTTERTRAIL_HOST";

/** The rule of the tracker's `data-release`, which the instance checks too. */
const RELEASE = /^[^\s\p{Cc}\p{Cs}]{1,200}$/u;
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const MAX_RETRY_AFTER_MS = 120_000;

export const isRelease = (release: string) => RELEASE.test(release);

/** The origin of an instance's address, or what is wrong with it. */
export function parseOrigin(text: string): { origin: string } | { problem: string } {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return { problem: "is not a URL" };
  }
  const local = LOCAL_HOSTS.has(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) {
    return { problem: "must start with https:// (http:// only for localhost)" };
  }
  if (url.username !== "" || url.password !== "") {
    return { problem: "must not have a user name or a password" };
  }
  if (url.pathname !== "/" || url.search !== "" || url.hash !== "" || /[?#]/.test(text)) {
    return { problem: "must have no path, query, or fragment" };
  }
  return { origin: url.origin };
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
  return Math.min(Math.max(milliseconds, 0), MAX_RETRY_AFTER_MS);
}

/** What went wrong with a request that got no answer. Its URL and headers are not in it. */
export function networkMessage(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  if (error.name === "TimeoutError") return "the instance did not answer in time";
  return error.cause instanceof Error ? `${error.message} (${error.cause.message})` : error.message;
}

/** How long to wait for each attempt by default, in milliseconds. */
export const DEFAULT_TIMEOUT_MS = 10_000;
/** Node.js runs a longer timer at once. */
const MAX_TIMEOUT_MS = 2_147_483_647;
/** The most attempts of one request. */
export const MAX_ATTEMPTS = 3;
/** The longest wait between attempts, whatever Retry-After asks. */
export const MAX_WAIT_MS = 30_000;

/** 1 second, then 2: the wait after attempt `attempt` (from 1) when the instance gave none. */
export const backoff = (attempt: number) => 1000 * 2 ** (attempt - 1);

/**
 * The origin of the instance's address, from `host` or else `OTTERTRAIL_HOST`.
 *
 * @param caller How the caller is named in the message, such as `track()`.
 */
export function readHost(host: unknown, caller: string): string {
  const text = host ?? process.env[HOST_VARIABLE];
  const where = host === undefined ? HOST_VARIABLE : "host";
  const example =
    "Use the address where the instance's dashboard opens, such as https://name.ottertrail.app.";
  if (text === undefined || text === "") {
    throw new TypeError(
      `Ottertrail: no instance address. Pass host to ${caller}, or set ${HOST_VARIABLE}. ${example}`,
    );
  }
  if (typeof text !== "string") throw new TypeError(`Ottertrail: ${where} must be a string.`);
  const parsed = parseOrigin(text);
  if ("problem" in parsed)
    throw new TypeError(`Ottertrail: ${where} ${parsed.problem}. ${example}`);
  return parsed.origin;
}

export function readTimeout(timeout: unknown): number {
  if (timeout === undefined) return DEFAULT_TIMEOUT_MS;
  if (
    typeof timeout !== "number" ||
    !Number.isInteger(timeout) ||
    timeout < 1 ||
    timeout > MAX_TIMEOUT_MS
  ) {
    throw new TypeError(
      `Ottertrail: timeout must be a whole number of milliseconds, from 1 to ${MAX_TIMEOUT_MS.toLocaleString("en-US")}.`,
    );
  }
  return timeout;
}

/** The answer's JSON object, or an empty object when it has none. */
export function readJson(text: string): object {
  try {
    const body: unknown = JSON.parse(text);
    if (typeof body === "object" && body !== null) return body;
  } catch {
    // A proxy can answer with a page that is not JSON.
  }
  return {};
}

/** A field of the answer, when it is text that is not empty. */
export function textIn(body: object, name: string): string | undefined {
  const value: unknown = Reflect.get(body, name);
  return typeof value === "string" && value !== "" ? value : undefined;
}

/**
 * The error of an answer that refused a request.
 *
 * @param caller How the caller is named in the message, such as `track()`.
 */
export function refusal(status: number, text: string, caller: string): OttertrailError {
  const body = readJson(text);
  const code = textIn(body, "error");
  const serverMessage = textIn(body, "message");
  let message = serverMessage ?? `the instance answered ${status}.`;
  if (status >= 300 && status < 400) {
    message = `the instance answered ${status}, a redirect, which ${caller} does not follow. Use the address where the instance's dashboard opens.`;
  }
  return new OttertrailError(`Ottertrail: ${message} (${status}${code ? ` ${code}` : ""})`, {
    status,
    code,
    serverMessage,
  });
}
