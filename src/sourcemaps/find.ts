import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";

const MAP_FILE = /\.[cm]?js\.map$/;
const MAX_PATH = 1024;

export interface MapFile {
  /** The .map file's path on the disk. */
  file: string;
  /** Its path under the build folder, with forward slashes, for messages. */
  name: string;
  /** The minified file's URL path, as a browser reports it in a stack. */
  path: string;
  bytes: number;
}

export interface Found {
  maps: MapFile[];
  warnings: string[];
}

/**
 * The URL path of a file at `segments` under the build folder. The URL parser encodes spaces and
 * other characters as a browser does; only what it would read as URL syntax is encoded first.
 */
export function urlPathFor(urlPrefix: string, segments: readonly string[]): string {
  const encoded = segments.map((segment) =>
    segment.replace(/[%?#\\]/g, (character) => encodeURIComponent(character)),
  );
  return new URL(urlPrefix + encoded.join("/"), "https://x.invalid").pathname;
}

/** The files under `dir`, by their path segments, in a stable order. Symlinks are skipped. */
async function* walk(dir: string, segments: string[] = []): AsyncGenerator<string[]> {
  const entries = await readdir(join(dir, ...segments), { withFileTypes: true });
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    // A symlink can point out of the build folder, and the maps found are deleted after upload.
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) yield* walk(dir, [...segments, entry.name]);
    else if (entry.isFile() && MAP_FILE.test(entry.name)) yield [...segments, entry.name];
  }
}

/** Every source map under `dir` that has its minified file next to it. */
export async function findMaps(dir: string, urlPrefix: string): Promise<Found> {
  const maps: MapFile[] = [];
  const warnings: string[] = [];
  for await (const segments of walk(dir)) {
    const file = join(dir, ...segments);
    const name = segments.join("/");
    const minified = await stat(file.slice(0, -".map".length)).catch(() => null);
    if (minified === null || !minified.isFile()) {
      warnings.push(`skipped ${name}: ${name.slice(0, -".map".length)} is not next to it.`);
      continue;
    }
    const last = segments.length - 1;
    const minifiedSegments = segments.map((segment, index) =>
      index === last ? segment.slice(0, -".map".length) : segment,
    );
    const path = urlPathFor(urlPrefix, minifiedSegments);
    if (path.length > MAX_PATH) {
      warnings.push(`skipped ${name}: its URL path is longer than ${MAX_PATH} characters.`);
      continue;
    }
    const { size } = await stat(file);
    maps.push({ file, name, path, bytes: size });
  }
  return { maps, warnings };
}
