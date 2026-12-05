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
