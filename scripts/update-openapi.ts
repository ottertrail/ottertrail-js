// Copies the API's newest OpenAPI file into tests/openapi.json, as the site serves it.
// Run it with `pnpm run api:update`, which then writes the methods again.
import { writeFileSync } from "node:fs";

const SOURCE = "https://ottertrail.dev/openapi.json";
const TARGET = new URL("../tests/openapi.json", import.meta.url);

const response = await fetch(SOURCE, { signal: AbortSignal.timeout(30_000) });
if (!response.ok) throw new Error(`update-openapi: ${SOURCE} answered ${response.status}.`);
const text = await response.text();
const spec: unknown = JSON.parse(text);
const version: unknown =
  typeof spec === "object" && spec !== null ? Reflect.get(spec, "openapi") : undefined;
if (typeof version !== "string" || !version.startsWith("3.1.")) {
  throw new Error(`update-openapi: ${SOURCE} is not an OpenAPI 3.1 file.`);
}
writeFileSync(TARGET, text);
console.log(`update-openapi: wrote tests/openapi.json from ${SOURCE}.`);
