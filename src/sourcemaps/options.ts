import { parseArgs } from "node:util";

import { SECRET_KEY_VARIABLE } from "../secret-key.ts";

export const HOST_VARIABLE = "OTTERTRAIL_HOST";
export const DEFAULT_CONCURRENCY = 2;
export const MAX_CONCURRENCY = 8;

/** The rule of the tracker's `data-release`, which the instance checks too. */
const RELEASE = /^[^\s\p{Cc}\p{Cs}]{1,200}$/u;
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

export const USAGE = `Usage: npx ottertrail sourcemaps upload [dir] [options]

Uploads the source maps of a website build to Ottertrail, so that error pages
show stack traces in your original code. It finds every *.js.map, *.mjs.map, and *.cjs.map
file under [dir] (default: dist), and uploads each one for the URL path of the
minified file next to it. Then it deletes each uploaded .map file, so that the
maps are not published with the site.

The project's secret key (sk_...) is read from ${SECRET_KEY_VARIABLE}.

Options:
  --release <release>   The release: the same value as the tracker's
                        data-release. Default: the commit, from
                        git rev-parse HEAD.
  --host <url>          The instance's address, where its dashboard opens, such
                        as https://name.ottertrail.app. Default: ${HOST_VARIABLE}.
  --url-prefix <path>   The URL path that [dir] is served from (default: /).
                        Example: --url-prefix /static/ when dist/app.js is
                        loaded from /static/app.js. A full URL counts by its
                        path only.
  --concurrency <n>     Uploads at the same time, 1 to ${MAX_CONCURRENCY} (default: ${DEFAULT_CONCURRENCY}).
  --dry-run             List each map and its URL path. Send and delete
                        nothing. No key is needed.
  --keep                Keep the .map files after they are uploaded.
  -h, --help            Show this help.

Exit codes: 0 when the command succeeds, including --dry-run and --help, 1 when
a map failed or none was found, 2 when the command line or the key is wrong.`;

export interface Options {
  /** As typed, resolved against the current folder later. */
  dir: string;
  /** Null when it comes from git. */
  release: string | null;
  /** The instance's origin. Null only for a dry run without a host. */
  origin: string | null;
  /** A URL path that starts and ends with "/". */
  urlPrefix: string;
  concurrency: number;
  dryRun: boolean;
  keep: boolean;
}

export type Parsed =
  | { kind: "help" }
  | { kind: "upload"; options: Options }
  | { kind: "error"; message: string };

const error = (message: string): Parsed => ({ kind: "error", message });

export function releaseProblem(release: string): string | null {
  if (RELEASE.test(release)) return null;
  return "--release must be 1 to 200 characters, without spaces or control characters. Use the same value as the tracker's data-release.";
}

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

/** "/", "/static/": the URL path that the build is served from. Null when it cannot be one. */
export function normalizeUrlPrefix(text: string): string | null {
  let prefix = text;
  if (/^https?:\/\//i.test(prefix)) {
    try {
      const url = new URL(prefix);
      if (url.search !== "" || url.hash !== "") return null;
      prefix = url.pathname;
    } catch {
      return null;
    }
  }
  if (/[?#\\\p{Cc}]/u.test(prefix)) return null;
  const trimmed = prefix.replace(/^\/+/, "").replace(/\/+$/, "");
  return trimmed === "" ? "/" : `/${trimmed}/`;
}

export function parseCommand(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
): Parsed {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      allowPositionals: true,
      strict: true,
      options: {
        release: { type: "string" },
        host: { type: "string" },
        "url-prefix": { type: "string" },
        concurrency: { type: "string" },
        "dry-run": { type: "boolean" },
        keep: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (cause) {
    if (argv.some((arg) => /^--?(?:secret-?)?key(?:=|$)/i.test(arg))) {
      return error(
        `the secret key is read from ${SECRET_KEY_VARIABLE} only, never from an option, so that it stays out of shell history and CI logs.`,
      );
    }
    const message = cause instanceof Error ? cause.message : String(cause);
    // Node.js's message goes on about positional arguments, which this command hardly needs.
    const unknown = /^Unknown option '([^']+)'/.exec(message);
    if (unknown !== null) return error(`unknown option ${unknown[1]}.`);
    return error(message.charAt(0).toLowerCase() + message.slice(1));
  }
  const { values, positionals } = parsed;
  if (values.help === true) return { kind: "help" };

  const [group, command, dir, ...extra] = positionals;
  if (group !== "sourcemaps" || command === undefined) {
    return error(
      group === undefined
        ? "no command. The command is: ottertrail sourcemaps upload [dir]."
        : `unknown command "${positionals.join(" ")}". The command is: ottertrail sourcemaps upload [dir].`,
    );
  }
  if (command !== "upload") {
    return error(`unknown command "sourcemaps ${command}". The command is: sourcemaps upload.`);
  }
  if (extra.length > 0) {
    return error("upload takes one folder. Put quotes around a path that has spaces.");
  }

  let release: string | null = null;
  if (values.release !== undefined) {
    const problem = releaseProblem(values.release);
    if (problem !== null) return error(problem);
    release = values.release;
  }

  const dryRun = values["dry-run"] === true;
  const hostText = values.host ?? env[HOST_VARIABLE] ?? "";
  const hostName = values.host === undefined ? HOST_VARIABLE : "--host";
  let origin: string | null = null;
  if (hostText === "") {
    if (!dryRun) {
      return error(
        `no instance address. Pass --host, or set ${HOST_VARIABLE}, to the address where the instance's dashboard opens, such as https://name.ottertrail.app.`,
      );
    }
  } else {
    const host = parseOrigin(hostText);
    if ("problem" in host) {
      return error(
        `${hostName} ${host.problem}. Use the address where the instance's dashboard opens, such as https://name.ottertrail.app.`,
      );
    }
    origin = host.origin;
  }

  const urlPrefix = normalizeUrlPrefix(values["url-prefix"] ?? "/");
  if (urlPrefix === null) {
    return error(
      "--url-prefix must be a URL path, such as /static/, without a query, a fragment, a backslash, or control characters.",
    );
  }

  let concurrency = DEFAULT_CONCURRENCY;
  if (values.concurrency !== undefined) {
    concurrency = /^\d{1,2}$/.test(values.concurrency) ? Number(values.concurrency) : 0;
    if (concurrency < 1 || concurrency > MAX_CONCURRENCY) {
      return error(`--concurrency must be a whole number from 1 to ${MAX_CONCURRENCY}.`);
    }
  }

  return {
    kind: "upload",
    options: {
      dir: dir ?? "dist",
      release,
      origin,
      urlPrefix,
      concurrency,
      dryRun,
      keep: values.keep === true,
    },
  };
}
