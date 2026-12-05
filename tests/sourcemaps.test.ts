import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gunzipSync } from "node:zlib";

import { afterEach, beforeEach, describe, expect, test } from "vite-plus/test";

import { findMaps, urlPathFor } from "../src/sourcemaps/find.ts";
import { normalizeUrlPrefix } from "../src/sourcemaps/options.ts";
import { main } from "../src/sourcemaps/run.ts";
import { parseRetryAfter } from "../src/sourcemaps/upload.ts";

const KEY = `sk_${"0123456789abcdef".repeat(4)}`;
const MAP = JSON.stringify({ version: 3, sources: ["a.ts"], names: [], mappings: "AAAA" });

interface Received {
  method: string;
  url: URL;
  headers: IncomingMessage["headers"];
  body: Buffer;
}

type Handler = (request: Received, response: ServerResponse) => void;

interface TestServer {
  origin: string;
  requests: Received[];
  /** Answers each request in turn; the last one answers every request after it. */
  answer: (...handlers: Handler[]) => void;
  close: () => Promise<void>;
}

const servers: TestServer[] = [];

async function startServer(): Promise<TestServer> {
  const requests: Received[] = [];
  let handlers: Handler[] = [stored()];
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const received = {
        method: request.method ?? "",
        url: new URL(request.url ?? "/", "http://localhost"),
        headers: request.headers,
        body: Buffer.concat(chunks),
      };
      requests.push(received);
      const handler = handlers.length > 1 ? handlers.shift() : handlers[0];
      handler?.(received, response);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("No port.");
  const { port } = address;
  const testServer: TestServer = {
    origin: `http://127.0.0.1:${port}`,
    requests,
    answer: (...next) => {
      handlers = next;
    },
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
  servers.push(testServer);
  return testServer;
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Handler {
  return (_request, response) => {
    response.writeHead(status, { "content-type": "application/json", ...headers });
    response.end(JSON.stringify(body));
  };
}

function stored(deleted: unknown[] = []): Handler {
  return json(201, { result: "stored", deleted });
}

function refused(status: number, error: string, message: string, headers = {}): Handler {
  return json(status, { error, message }, headers);
}

const dropConnection: Handler = (_request, response) => {
  response.socket?.destroy();
};

let folder: string;

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), "ottertrail-sourcemaps-"));
});

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
  await rm(folder, { recursive: true, force: true });
});

/** Writes files under the temp folder: a map's minified file is written too, unless it is null. */
async function build(files: Record<string, string | null>): Promise<void> {
  for (const [name, content] of Object.entries(files)) {
    const file = join(folder, name);
    await mkdir(dirname(file), { recursive: true });
    if (content !== null) await writeFile(file, content);
  }
}

async function buildMaps(...names: string[]): Promise<void> {
  const files: Record<string, string> = {};
  for (const name of names) {
    files[`dist/${name}`] = "console.log(1);";
    files[`dist/${name}.map`] = MAP;
  }
  await build(files);
}

interface Result {
  code: number;
  stdout: string;
  stderr: string;
  waits: number[];
}

async function cli(args: string[], env: Record<string, string | undefined> = {}): Promise<Result> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const waits: number[] = [];
  const code = await main(args, {
    cwd: folder,
    env: { OTTERTRAIL_SECRET_KEY: KEY, ...env },
    stdout: (line) => stdout.push(line),
    stderr: (line) => stderr.push(line),
    sleep: async (milliseconds) => {
      waits.push(milliseconds);
    },
  });
  return { code, stdout: stdout.join("\n"), stderr: stderr.join("\n"), waits };
}

async function upload(server: TestServer, ...args: string[]): Promise<Result> {
  return cli(["sourcemaps", "upload", "--release", "1.0.0", "--host", server.origin, ...args]);
}

describe("URL paths", () => {
  test.each([
    ["/", ["app.js"], "/app.js"],
    ["/static/", ["app.js"], "/static/app.js"],
    ["/", ["assets", "js", "app.js"], "/assets/js/app.js"],
    ["/", ["my app", "Zoë 🦦.js"], "/my%20app/Zo%C3%AB%20%F0%9F%A6%A6.js"],
    ["/", ["100%.js"], "/100%25.js"],
    ["/", ["a?b#c.js"], "/a%3Fb%23c.js"],
    ["/", ["a\\b.js"], "/a%5Cb.js"],
  ])("prefix %j and %j give %j", (prefix, segments, path) => {
    expect(urlPathFor(prefix, segments)).toBe(path);
    // The contract: exactly what the URL parser gives back for it.
    expect(new URL(path, "https://x.invalid").pathname).toBe(path);
  });

  test.each([
    ["/", "/"],
    ["", "/"],
    ["static", "/static/"],
    ["/static", "/static/"],
    ["//static//", "/static/"],
    ["/a/b/", "/a/b/"],
    ["https://cdn.example.com/assets", "/assets/"],
    ["https://cdn.example.com", "/"],
    ["/a?b", null],
    ["/a#b", null],
    ["\\a", null],
    ["/a\nb", null],
    ["https://cdn.example.com/a?b=1", null],
  ])("prefix %j is %j", (prefix, normalized) => {
    expect(normalizeUrlPrefix(prefix)).toBe(normalized);
  });

  test("finds maps in nested folders, with their URL paths, and skips a map without its file", async () => {
    await build({
      "dist/app.js": "",
      "dist/app.js.map": MAP,
      "dist/assets/chunk.mjs": "",
      "dist/assets/chunk.mjs.map": MAP,
      "dist/server/entry.cjs": "",
      "dist/server/entry.cjs.map": MAP,
      "dist/my app/Zoë.js": "",
      "dist/my app/Zoë.js.map": MAP,
      "dist/orphan.js.map": MAP,
      "dist/style.css.map": MAP,
      "dist/style.css": "",
      "dist/readme.txt": "",
    });
    const found = await findMaps(join(folder, "dist"), "/static/");
    expect(found.maps.map(({ name, path }) => [name, path])).toEqual([
      ["app.js.map", "/static/app.js"],
      ["assets/chunk.mjs.map", "/static/assets/chunk.mjs"],
      ["my app/Zoë.js.map", "/static/my%20app/Zo%C3%AB.js"],
      ["server/entry.cjs.map", "/static/server/entry.cjs"],
    ]);
    expect(found.warnings).toEqual(["skipped orphan.js.map: orphan.js is not next to it."]);
  });

  test("does not follow a symlink out of the folder", async () => {
    await build({
      "dist/app.js": "",
      "dist/app.js.map": MAP,
      "outside/x.js": "",
      "outside/x.js.map": MAP,
    });
    await symlink(join(folder, "outside"), join(folder, "dist/linked"));
    await symlink(join(folder, "outside/x.js.map"), join(folder, "dist/x.js.map"));
    const found = await findMaps(join(folder, "dist"), "/");
    expect(found.maps.map((map) => map.name)).toEqual(["app.js.map"]);
  });

  test("skips a map whose URL path is longer than 1,024 characters", async () => {
    await build({ "dist/x.js": "", "dist/x.js.map": MAP });
    const found = await findMaps(join(folder, "dist"), `/${"a".repeat(1019)}/`);
    expect(found.maps).toEqual([]);
    expect(found.warnings).toEqual([
      "skipped x.js.map: its URL path is longer than 1024 characters.",
    ]);
    // 1,024 characters is the most.
    expect((await findMaps(join(folder, "dist"), `/${"a".repeat(1018)}/`)).maps).toHaveLength(1);
  });
});

describe("the request", () => {
  test("PUTs each map, gzip-compressed, with the key, the release, and the path", async () => {
    const server = await startServer();
    await buildMaps("assets/app.js", "my app/é.mjs");
    const result = await upload(server, "--url-prefix", "/static/");
    expect(result.code).toBe(0);
    expect(server.requests).toHaveLength(2);
    const paths = server.requests
      .map((request) => request.url.searchParams.get("path") ?? "")
      .toSorted();
    expect(paths).toEqual(["/static/assets/app.js", "/static/my%20app/%C3%A9.mjs"]);
    for (const request of server.requests) {
      expect(request.method).toBe("PUT");
      expect(request.url.pathname).toBe("/api/source-maps");
      expect(request.url.searchParams.get("release")).toBe("1.0.0");
      expect(request.headers.authorization).toBe(`Bearer ${KEY}`);
      expect(request.headers["content-type"]).toBe("application/json");
      expect(request.headers["content-encoding"]).toBe("gzip");
      expect(gunzipSync(request.body).toString()).toBe(MAP);
    }
  });

  test("prints stored and replaced, then a summary, and never the key", async () => {
    const server = await startServer();
    await buildMaps("a.js", "b.js");
    server.answer(stored(), json(200, { result: "replaced", deleted: [] }));
    const result = await upload(server, "--concurrency", "1");
    expect(result.code).toBe(0);
    expect(result.stdout).toBe(
      [
        "Release 1.0.0.",
        `Uploading 2 source maps to ${server.origin}.`,
        "stored   /a.js  a.js.map",
        "replaced /b.js  b.js.map",
        "Release 1.0.0: 1 stored, 1 replaced, 0 failed. Deleted 2 .map files.",
      ].join("\n"),
    );
    expect(result.stderr).toBe("");
    expect(result.stdout).not.toContain(KEY.slice(3, 20));
  });

  test("prints each release that was deleted for room once, and why", async () => {
    const server = await startServer();
    await buildMaps("a.js", "b.js");
    const deleted = [
      { project: "Acme shop", release: "0.9.0", maps: 12, bytes: 3_400_000 },
      { project: "Acme shop", release: "0.9.1", maps: 1, bytes: 900 },
    ];
    server.answer(stored(deleted), stored([deleted[1]]));
    const result = await upload(server, "--concurrency", "1");
    expect(result.code).toBe(0);
    expect(result.stderr).toBe(
      [
        "Warning: to make room, the instance deleted the 12 source maps (3.4 MB) of release 0.9.0 of the project Acme shop.",
        "Warning: to make room, the instance deleted the 1 source map (900 B) of release 0.9.1 of the project Acme shop.",
        "Warning: the instance's space for source maps was full. It deletes the maps of the oldest releases first. The Source maps tab in the project's settings shows what is left.",
      ].join("\n"),
    );
  });

  test("follows a redirect to another origin, with the key", async () => {
    const moved = await startServer();
    const old = await startServer();
    old.answer((request, response) => {
      response.writeHead(307, {
        location: `${moved.origin}${request.url.pathname}${request.url.search}`,
      });
      response.end();
    });
    await buildMaps("a.js", "b.js");
    const result = await upload(old);
    expect(result.code).toBe(0);
    expect(moved.requests).toHaveLength(2);
    expect(moved.requests[0]?.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(gunzipSync(moved.requests[0]?.body ?? Buffer.alloc(0)).toString()).toBe(MAP);
    expect(result.stdout.match(/^Note: /gm)).toHaveLength(1);
    expect(result.stdout).toContain(
      `Note: ${old.origin} sends the uploads to ${moved.origin}. Use --host ${moved.origin} to skip the redirect.`,
    );
  });

  test("does not send the key to a redirect over plain http", async () => {
    const server = await startServer();
    server.answer((_request, response) => {
      response.writeHead(307, { location: "http://example.com/api/source-maps" });
      response.end();
    });
    await buildMaps("a.js", "b.js");
    const result = await upload(server, "--concurrency", "1");
    expect(result.code).toBe(1);
    expect(server.requests).toHaveLength(1);
    expect(result.stderr).toContain(
      "failed   /a.js  a.js.map: refused the redirect to http://example.com. Use HTTPS without a user name or password. HTTP is allowed only for localhost.",
    );
    expect(result.stderr).toContain("1 source map was not sent");
  });
});

describe("retries", () => {
  test("429 and 503 wait for Retry-After", async () => {
    const server = await startServer();
    await buildMaps("a.js");
    server.answer(
      refused(429, "too_many_uploads", "Wait.", { "retry-after": "3" }),
      refused(503, "busy", "Busy.", { "retry-after": "0" }),
      stored(),
    );
    const result = await upload(server);
    expect(result.code).toBe(0);
    expect(result.waits).toEqual([3000, 0]);
    expect(server.requests).toHaveLength(3);
  });

  test("without Retry-After, wait 1, 2, 4, then 8 seconds, then fail", async () => {
    const server = await startServer();
    await buildMaps("a.js");
    server.answer(refused(503, "busy", "The instance is busy."));
    const result = await upload(server);
    expect(result.code).toBe(1);
    expect(result.waits).toEqual([1000, 2000, 4000, 8000]);
    expect(server.requests).toHaveLength(5);
    expect(result.stderr).toContain("failed   /a.js  a.js.map: The instance is busy. (503)");
    expect(existsSync(join(folder, "dist/a.js.map"))).toBe(true);
  });

  test.each([502, 504])("%i is retried the same way, without Retry-After", async (status) => {
    const server = await startServer();
    await buildMaps("a.js");
    server.answer((_request, response) => {
      response.writeHead(status, { "retry-after": "30" });
      response.end("<html>Bad gateway</html>");
    }, stored());
    const result = await upload(server);
    expect(result.code).toBe(0);
    expect(result.waits).toEqual([1000]);
  });

  test("a network error is retried, up to 4 times", async () => {
    const server = await startServer();
    await buildMaps("a.js", "b.js");
    server.answer(dropConnection, dropConnection, stored());
    const ok = await upload(server, "--concurrency", "1");
    expect(ok.code).toBe(0);
    expect(ok.waits).toEqual([1000, 2000]);

    server.answer(dropConnection);
    await buildMaps("a.js");
    const failed = await upload(server);
    expect(failed.code).toBe(1);
    expect(failed.waits).toEqual([1000, 2000, 4000, 8000]);
    expect(failed.stderr).toMatch(
      /failed {3}\/a\.js {2}a\.js\.map: could not reach the instance: fetch failed/,
    );
  });

  test("408 is tried once more", async () => {
    const server = await startServer();
    await buildMaps("a.js", "b.js");
    server.answer(
      refused(408, "timeout", "Too slow."),
      stored(),
      refused(408, "timeout", "Too slow."),
    );
    const result = await upload(server, "--concurrency", "1");
    expect(result.code).toBe(1);
    expect(server.requests).toHaveLength(4);
    expect(result.stdout).toContain("stored   /a.js  a.js.map");
    expect(result.stderr).toContain("failed   /b.js  b.js.map: Too slow. (408)");
  });

  test.each([
    [401, "bad_key", "This key is not a project's secret key."],
    [403, "over_disk_limit", "The instance is over its disk limit."],
    [409, "too_large_for_plan", "This map does not fit in your plan's space."],
  ])("%i stops the uploads that have not started", async (status, code, message) => {
    const server = await startServer();
    await buildMaps("a.js", "b.js", "c.js");
    server.answer(refused(status, code, message));
    const result = await upload(server, "--concurrency", "1");
    expect(result.code).toBe(1);
    expect(server.requests).toHaveLength(1);
    expect(result.waits).toEqual([]);
    expect(result.stderr).toBe(
      [
        `failed   /a.js  a.js.map: ${message} (${status})`,
        "Stopped: the other uploads would fail the same way, so 2 source maps were not sent.",
        "Release 1.0.0: 0 stored, 0 replaced, 1 failed, 2 not sent. Deleted 0 .map files.",
      ].join("\n"),
    );
    for (const name of ["a", "b", "c"]) {
      expect(existsSync(join(folder, `dist/${name}.js.map`))).toBe(true);
    }
  });

  test("another refusal fails that map only", async () => {
    const server = await startServer();
    await buildMaps("a.js", "b.js");
    server.answer(refused(422, "bad_source_map", "Not a source map: no mappings."), stored());
    const result = await upload(server, "--concurrency", "1");
    expect(result.code).toBe(1);
    expect(server.requests).toHaveLength(2);
    expect(result.stderr).toContain(
      "failed   /a.js  a.js.map: Not a source map: no mappings. (422)",
    );
    expect(result.stderr).toContain(
      "Release 1.0.0: 1 stored, 0 replaced, 1 failed. Deleted 1 .map file.",
    );
    expect(existsSync(join(folder, "dist/a.js.map"))).toBe(true);
    expect(existsSync(join(folder, "dist/b.js.map"))).toBe(false);
  });

  test("an answer that is not JSON gives its status", async () => {
    const server = await startServer();
    await buildMaps("a.js");
    server.answer((_request, response) => {
      response.writeHead(400);
      response.end("Bad request");
    });
    const result = await upload(server);
    expect(result.stderr).toContain("failed   /a.js  a.js.map: the instance answered 400.");
  });

  test.each([
    [null, null],
    ["5", 5000],
    ["1000", 120_000],
    ["soon", null],
  ])("Retry-After %j is %j ms", (value, milliseconds) => {
    expect(parseRetryAfter(value)).toBe(milliseconds);
  });

  test("Retry-After as a date", () => {
    const now = Date.parse("2026-12-05T10:00:00Z");
    expect(parseRetryAfter("Sat, 05 Dec 2026 10:00:07 GMT", now)).toBe(7000);
    expect(parseRetryAfter("Sat, 05 Dec 2026 09:00:00 GMT", now)).toBe(0);
  });
});

describe("the .map files", () => {
  test("are deleted after their upload, and the minified files stay", async () => {
    const server = await startServer();
    await buildMaps("a.js", "nested/b.js");
    const result = await upload(server);
    expect(result.code).toBe(0);
    expect(existsSync(join(folder, "dist/a.js.map"))).toBe(false);
    expect(existsSync(join(folder, "dist/nested/b.js.map"))).toBe(false);
    expect(existsSync(join(folder, "dist/a.js"))).toBe(true);
  });

  test("--keep keeps them", async () => {
    const server = await startServer();
    await buildMaps("a.js");
    const result = await upload(server, "--keep");
    expect(result.code).toBe(0);
    expect(existsSync(join(folder, "dist/a.js.map"))).toBe(true);
    expect(result.stdout).toContain(
      "Release 1.0.0: 1 stored, 0 replaced, 0 failed. The .map files were kept.",
    );
  });

  test("--dry-run lists them, and sends and deletes nothing, without a key or a host", async () => {
    await buildMaps("a.js", "my app/b.js");
    const result = await cli(
      [
        "sourcemaps",
        "upload",
        "--release",
        "1.0.0",
        "--dry-run",
        "--url-prefix",
        "https://cdn.example.com/s/",
      ],
      { OTTERTRAIL_SECRET_KEY: undefined },
    );
    expect(result.code).toBe(0);
    expect(result.stdout).toBe(
      [
        "Release 1.0.0.",
        "Dry run: nothing is sent or deleted.",
        "/s/a.js           a.js.map (61 B)",
        "/s/my%20app/b.js  my app/b.js.map (61 B)",
        "2 source maps to upload.",
      ].join("\n"),
    );
    expect(existsSync(join(folder, "dist/a.js.map"))).toBe(true);
  });

  test("none found is exit 1", async () => {
    const server = await startServer();
    await build({ "dist/a.js": "", "dist/b.js.map": MAP });
    const result = await upload(server);
    expect(result.code).toBe(1);
    expect(server.requests).toHaveLength(0);
    expect(result.stderr).toBe(
      [
        "Warning: skipped b.js.map: b.js is not next to it.",
        "Error: found no source maps (*.js.map, *.mjs.map, *.cjs.map) with their file next to them in dist. Does the build write source maps?",
      ].join("\n"),
    );
  });

  test("takes another folder", async () => {
    const server = await startServer();
    await build({ "build/out/a.js": "", "build/out/a.js.map": MAP });
    const result = await upload(server, "build/out");
    expect(result.code).toBe(0);
    expect(server.requests[0]?.url.searchParams.get("path")).toBe("/a.js");
  });
});

function git(...args: string[]): string {
  return execFileSync(
    "git",
    [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "core.hooksPath=/dev/null",
      ...args,
    ],
    { cwd: folder, encoding: "utf8" },
  ).trim();
}

describe("the release", () => {
  test("defaults to the git commit", async () => {
    const server = await startServer();
    git("init", "--quiet");
    git("commit", "--quiet", "--allow-empty", "-m", "build");
    const commit = git("rev-parse", "HEAD");
    await buildMaps("a.js");
    const result = await cli(["sourcemaps", "upload", "--host", server.origin]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain(`Release ${commit}, the commit from git.`);
    expect(server.requests[0]?.url.searchParams.get("release")).toBe(commit);
  });

  test("--release wins over git", async () => {
    const server = await startServer();
    git("init", "--quiet");
    git("commit", "--quiet", "--allow-empty", "-m", "build");
    await buildMaps("a.js");
    const result = await upload(server);
    expect(result.code).toBe(0);
    expect(server.requests[0]?.url.searchParams.get("release")).toBe("1.0.0");
  });

  test("without git and --release, exit 2", async () => {
    const server = await startServer();
    await buildMaps("a.js");
    const result = await cli(["sourcemaps", "upload", "--host", server.origin]);
    expect(result.code).toBe(2);
    expect(server.requests).toHaveLength(0);
    expect(result.stderr).toContain(
      "Error: no release: git rev-parse HEAD found no commit here. Pass --release, with the same value as the tracker's data-release.",
    );
  });

  test.each(["", "1.0 beta", "a\u0000b", "a\ud83d", "x".repeat(201)])(
    "refuses %j, as the tracker does",
    async (release) => {
      const result = await cli([
        "sourcemaps",
        "upload",
        "--release",
        release,
        "--host",
        "https://a.example",
      ]);
      expect(result.code).toBe(2);
      expect(result.stderr).toContain(
        "Error: --release must be 1 to 200 characters, without spaces or control characters. Use the same value as the tracker's data-release.",
      );
    },
  );

  test("accepts 200 characters and non-ASCII ones", async () => {
    const server = await startServer();
    await buildMaps("a.js");
    const release = `é🦦${"x".repeat(198)}`;
    const result = await cli([
      "sourcemaps",
      "upload",
      "--release",
      release,
      "--host",
      server.origin,
    ]);
    expect(result.code).toBe(0);
    expect(server.requests[0]?.url.searchParams.get("release")).toBe(release);
  });
});

describe("the command line", () => {
  test("--help", async () => {
    const result = await cli(["sourcemaps", "upload", "--help"]);
    expect(result.code).toBe(0);
    expect(result.stdout).toMatch(/^Usage: npx ottertrail sourcemaps upload \[dir\] \[options\]/);
    expect(result.stdout).toContain("--keep");
    expect((await cli(["--help"])).stdout).toBe(result.stdout);
  });

  test.each([
    [[], "Error: no command. The command is: ottertrail sourcemaps upload [dir]."],
    [
      ["upload"],
      'Error: unknown command "upload". The command is: ottertrail sourcemaps upload [dir].',
    ],
    [
      ["sourcemaps", "list"],
      'Error: unknown command "sourcemaps list". The command is: sourcemaps upload.',
    ],
    [
      ["sourcemaps", "upload", "a", "b"],
      "Error: upload takes one folder. Put quotes around a path that has spaces.",
    ],
    [["sourcemaps", "upload", "--foo"], "Error: unknown option --foo."],
    [
      ["sourcemaps", "upload", "--concurrency", "9"],
      "Error: --concurrency must be a whole number from 1 to 8.",
    ],
    [
      ["sourcemaps", "upload", "--concurrency", "0"],
      "Error: --concurrency must be a whole number from 1 to 8.",
    ],
    [
      ["sourcemaps", "upload", "--url-prefix", "/a?b"],
      "Error: --url-prefix must be a URL path, such as /static/, without a query, a fragment, a backslash, or control characters.",
    ],
    [
      ["sourcemaps", "upload", "--key", KEY],
      "Error: the secret key is read from OTTERTRAIL_SECRET_KEY only, never from an option, so that it stays out of shell history and CI logs.",
    ],
  ])("%j is exit 2", async (args, message) => {
    const result = await cli([...args, "--host", "https://a.example", "--release", "1"]);
    expect(result.code).toBe(2);
    expect(result.stderr).toBe(
      `${message}\nRun npx ottertrail sourcemaps upload --help for the options.`,
    );
    expect(result.stderr).not.toContain(KEY.slice(3, 20));
  });

  test.each([
    ["http://a.example", "--host must start with https:// (http:// only for localhost)"],
    ["ftp://a.example", "--host must start with https:// (http:// only for localhost)"],
    ["https://a.example/app", "--host must have no path, query, or fragment"],
    ["https://a.example/?x", "--host must have no path, query, or fragment"],
    ["https://user:pass@a.example", "--host must not have a user name or a password"],
    ["a.example", "--host is not a URL"],
  ])("--host %j is exit 2", async (host, message) => {
    await buildMaps("a.js");
    const result = await cli(["sourcemaps", "upload", "--release", "1", "--host", host]);
    expect(result.code).toBe(2);
    expect(result.stderr.split("\n")[0]).toBe(
      `Error: ${message}. Use the address where the instance's dashboard opens, such as https://name.ottertrail.app.`,
    );
  });

  test("the host comes from OTTERTRAIL_HOST, and --host wins", async () => {
    const server = await startServer();
    await buildMaps("a.js");
    const fromEnv = await cli(["sourcemaps", "upload", "--release", "1", "--keep"], {
      OTTERTRAIL_HOST: server.origin,
    });
    expect(fromEnv.code).toBe(0);
    const bad = await cli(["sourcemaps", "upload", "--release", "1"], {
      OTTERTRAIL_HOST: "http://a.example",
    });
    expect(bad.stderr.split("\n")[0]).toMatch(/^Error: OTTERTRAIL_HOST must start with https:\/\//);
    const flag = await cli(["sourcemaps", "upload", "--release", "1", "--host", server.origin], {
      OTTERTRAIL_HOST: "http://a.example",
    });
    expect(flag.code).toBe(0);
    expect(server.requests).toHaveLength(2);
  });

  test("no host is exit 2", async () => {
    await buildMaps("a.js");
    const result = await cli(["sourcemaps", "upload", "--release", "1"]);
    expect(result.code).toBe(2);
    expect(result.stderr.split("\n")[0]).toBe(
      "Error: no instance address. Pass --host, or set OTTERTRAIL_HOST, to the address where the instance's dashboard opens, such as https://name.ottertrail.app.",
    );
  });

  test("a folder that does not exist is exit 2", async () => {
    const result = await cli([
      "sourcemaps",
      "upload",
      "build",
      "--release",
      "1",
      "--host",
      "https://a.example",
    ]);
    expect(result.code).toBe(2);
    expect(result.stderr.split("\n")[0]).toBe("Error: the folder build does not exist.");
  });
});

describe("the secret key", () => {
  test.each([undefined, ""])("none is exit 2: %j", async (key) => {
    const server = await startServer();
    await buildMaps("a.js");
    const result = await cli(["sourcemaps", "upload", "--release", "1", "--host", server.origin], {
      OTTERTRAIL_SECRET_KEY: key,
    });
    expect(result.code).toBe(2);
    expect(result.stderr).toBe(
      "Error: no secret key. Set OTTERTRAIL_SECRET_KEY to the project's secret key.",
    );
    expect(server.requests).toHaveLength(0);
  });

  test.each([
    `pk_${KEY.slice(3)}`,
    KEY.toUpperCase().replace("SK_", "sk_"),
    `${KEY}\n`,
    `sk_${"g".repeat(64)}`,
  ])(
    "an invalid one is exit 2, with signUserId()'s message, and is never printed: %#",
    async (key) => {
      await buildMaps("a.js");
      for (const extra of [[], ["--dry-run"]]) {
        const result = await cli(
          ["sourcemaps", "upload", "--release", "1", "--host", "https://a.example", ...extra],
          {
            OTTERTRAIL_SECRET_KEY: key,
          },
        );
        expect(result.code).toBe(2);
        expect(result.stderr).toBe(
          "Error: the secret key is not valid. Use the project's secret key: sk_ followed by 64 lower-case hex characters.",
        );
        expect(result.stderr + result.stdout).not.toContain(key.slice(3, 20));
      }
    },
  );

  test("a key that a server's message repeats is hidden", async () => {
    const server = await startServer();
    await buildMaps("a.js");
    server.answer(refused(401, "bad_key", `No project has ${KEY}.`));
    const result = await upload(server);
    expect(result.stderr).toContain("failed   /a.js  a.js.map: No project has sk_[hidden]. (401)");
    expect(result.stderr).not.toContain(KEY.slice(3, 20));
  });
});
