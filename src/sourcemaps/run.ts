import { execFile } from "node:child_process";
import { stat, unlink } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

import { INVALID_SECRET_KEY, SECRET_KEY_VARIABLE, secretKeyProblem } from "../secret-key.ts";
import { findMaps, type MapFile } from "./find.ts";
import { parseCommand, releaseProblem, USAGE } from "./options.ts";
import { type Deleted, type Outcome, uploadMap } from "./upload.ts";

const run = promisify(execFile);

export const EXIT_OK = 0;
export const EXIT_FAILED = 1;
export const EXIT_USAGE = 2;

export interface Io {
  cwd: string;
  env: Readonly<Record<string, string | undefined>>;
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  /** Waits between retries. Tests make it fast. */
  sleep?: (milliseconds: number) => Promise<void>;
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

function sizeText(bytes: number): string {
  if (bytes < 1000) return `${bytes} B`;
  if (bytes < 1_000_000) return `${(bytes / 1000).toFixed(1)} kB`;
  return `${(bytes / 1_000_000).toFixed(1)} MB`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function gitCommit(cwd: string): Promise<string | null> {
  try {
    const { stdout } = await run("git", ["rev-parse", "HEAD"], { cwd, timeout: 10_000 });
    const commit = stdout.trim();
    return releaseProblem(commit) === null ? commit : null;
  } catch {
    return null;
  }
}

/** Runs `ottertrail …` and returns its exit code. */
export async function main(argv: readonly string[], io: Io): Promise<number> {
  const secretKey = io.env[SECRET_KEY_VARIABLE];
  // Nothing printed may hold the key, whatever a server or an error message says.
  const redact = (line: string) => {
    let text = line.replace(/\bsk_[0-9a-zA-Z]{8,}/g, "sk_[hidden]");
    if (secretKey !== undefined && secretKey.length >= 8)
      text = text.replaceAll(secretKey, "[hidden]");
    return text;
  };
  const out = (line: string) => io.stdout(redact(line));
  const err = (line: string) => io.stderr(redact(line));
  const usageError = (message: string) => {
    err(`Error: ${message}`);
    err("Run npx ottertrail sourcemaps upload --help for the options.");
    return EXIT_USAGE;
  };

  const parsed = parseCommand(argv, io.env);
  if (parsed.kind === "help") {
    out(USAGE);
    return EXIT_OK;
  }
  if (parsed.kind === "error") return usageError(parsed.message);
  const options = parsed.options;

  // A dry run needs no key, but a key that is there is checked.
  const keyProblem = secretKeyProblem(secretKey);
  if (keyProblem === "invalid" || (keyProblem === "missing" && !options.dryRun)) {
    err(
      keyProblem === "missing"
        ? `Error: no secret key. Set ${SECRET_KEY_VARIABLE} to the project's secret key.`
        : `Error: ${INVALID_SECRET_KEY}`,
    );
    return EXIT_USAGE;
  }

  const dir = resolve(io.cwd, options.dir);
  const dirStat = await stat(dir).catch(() => null);
  if (dirStat === null) return usageError(`the folder ${options.dir} does not exist.`);
  if (!dirStat.isDirectory()) return usageError(`${options.dir} is not a folder.`);

  let release = options.release;
  if (release === null) {
    release = await gitCommit(io.cwd);
    if (release === null) {
      return usageError(
        "no release: git rev-parse HEAD found no commit here. Pass --release, with the same value as the tracker's data-release.",
      );
    }
    out(`Release ${release}, the commit from git.`);
  } else {
    out(`Release ${release}.`);
  }

  let found;
  try {
    found = await findMaps(dir, options.urlPrefix);
  } catch (error) {
    err(`Error: could not read ${options.dir}: ${errorMessage(error)}`);
    return EXIT_FAILED;
  }
  for (const warning of found.warnings) err(`Warning: ${warning}`);
  const { maps } = found;
  if (maps.length === 0) {
    err(
      `Error: found no source maps (*.js.map, *.mjs.map, *.cjs.map) with their file next to them in ${options.dir}. Does the build write source maps?`,
    );
    return EXIT_FAILED;
  }

  const width = Math.max(...maps.map((map) => map.path.length));
  const line = (label: string, map: MapFile, detail = "") =>
    `${label.padEnd(8)} ${map.path.padEnd(width)}  ${map.name}${detail}`;

  if (options.dryRun) {
    out(`Dry run: nothing is sent or deleted.`);
    for (const map of maps) out(`${map.path.padEnd(width)}  ${map.name} (${sizeText(map.bytes)})`);
    out(`${plural(maps.length, "source map")} to upload.`);
    return EXIT_OK;
  }

  // parseCommand asks for a host when it is not a dry run, and the key was checked above.
  const origin = options.origin ?? "";
  out(`Uploading ${plural(maps.length, "source map")} to ${origin}.`);

  const redirects = new Set<string>();
  const deletedReleases = new Map<string, Deleted>();
  const context = {
    origin,
    release,
    secretKey: secretKey ?? "",
    sleep: io.sleep ?? ((milliseconds: number) => delay(milliseconds)),
    onRedirect: (from: string, to: string) => {
      if (redirects.has(to)) return;
      redirects.add(to);
      out(`Note: ${from} sends the uploads to ${to}. Use --host ${to} to skip the redirect.`);
    },
  };
  const counts = { stored: 0, replaced: 0, failed: 0, removed: 0, notRemoved: 0 };
  let stopped = false;
  let next = 0;

  const finish = async (map: MapFile, outcome: Outcome) => {
    if (outcome.status === "failed") {
      counts.failed++;
      err(line("failed", map, `: ${outcome.message}`));
      return;
    }
    counts[outcome.status]++;
    for (const deleted of outcome.deleted) {
      const key = JSON.stringify([deleted.project, deleted.release]);
      if (deletedReleases.has(key)) continue;
      deletedReleases.set(key, deleted);
      const project = deleted.project === "" ? "" : ` of the project ${deleted.project}`;
      err(
        `Warning: to make room, the instance deleted the ${plural(deleted.maps, "source map")} (${sizeText(deleted.bytes)}) of release ${deleted.release}${project}.`,
      );
    }
    if (options.keep) {
      out(line(outcome.status, map));
      return;
    }
    try {
      await unlink(map.file);
      counts.removed++;
      out(line(outcome.status, map));
    } catch (error) {
      counts.notRemoved++;
      err(line(outcome.status, map, `, but it could not be deleted: ${errorMessage(error)}`));
    }
  };

  const worker = async () => {
    while (!stopped && next < maps.length) {
      const map = maps[next++];
      if (map === undefined) break;
      let outcome: Outcome;
      try {
        outcome = await uploadMap(map, context);
      } catch (error) {
        outcome = { status: "failed", message: errorMessage(error), stop: false };
      }
      if (outcome.status === "failed" && outcome.stop) stopped = true;
      await finish(map, outcome);
    }
  };
  await Promise.all(Array.from({ length: Math.min(options.concurrency, maps.length) }, worker));

  const notSent = maps.length - counts.stored - counts.replaced - counts.failed;
  if (notSent > 0) {
    err(
      `Stopped: the other uploads would fail the same way, so ${plural(notSent, "source map")} ${notSent === 1 ? "was" : "were"} not sent.`,
    );
  }
  if (deletedReleases.size > 0) {
    err(
      "Warning: the instance's space for source maps was full. It deletes the maps of the oldest releases first. The Source maps tab in the project's settings shows what is left.",
    );
  }

  const parts = [
    `${counts.stored} stored`,
    `${counts.replaced} replaced`,
    `${counts.failed} failed`,
  ];
  if (notSent > 0) parts.push(`${notSent} not sent`);
  if (found.warnings.length > 0) parts.push(`${found.warnings.length} skipped`);
  let summary = `Release ${release}: ${parts.join(", ")}.`;
  if (options.keep) summary += " The .map files were kept.";
  else {
    summary += ` Deleted ${plural(counts.removed, ".map file")}`;
    summary += counts.notRemoved > 0 ? `, and could not delete ${counts.notRemoved}.` : ".";
  }
  const ok = counts.failed === 0 && notSent === 0 && counts.notRemoved === 0;
  if (ok) out(summary);
  else err(summary);
  return ok ? EXIT_OK : EXIT_FAILED;
}
