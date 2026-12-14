import { createHmac } from "node:crypto";

import { INVALID_SECRET_KEY, secretKeyProblem } from "./secret-key.ts";
import { cleanUserId } from "./user-id.ts";

export { OttertrailError, track } from "./track.ts";
export type { TrackEvent, TrackOptions, TrackResult } from "./track.ts";
export { OttertrailNetworkError } from "./errors.ts";
export { Ottertrail } from "./api/client.ts";
export type { OttertrailOptions } from "./api/client.ts";
export type { JsonObject, JsonValue } from "./api/json.ts";
export type * from "./api/params.ts";

/**
 * Signs the ID of a signed-in user, so that Ottertrail can trust it.
 *
 * Put the signature in the page beside the ID: in `data-user-signature` on the tracker's script
 * tag, or as the second argument of `ottertrail.identify(id, signature)`.
 *
 * @param userId The user's ID: a string, or a safe integer. It is trimmed, as the tracker trims it.
 * @param secretKey The project's secret key. Defaults to `process.env.OTTERTRAIL_SECRET_KEY`.
 * @returns The HMAC-SHA256 of the trimmed ID, as lower-case hex.
 * @throws {TypeError} If the ID or the key is not valid.
 */
export function signUserId(
  userId: string | number,
  secretKey: string | undefined = process.env.OTTERTRAIL_SECRET_KEY,
): string {
  const id = cleanUserId(userId);
  checkSecretKey(secretKey);
  return createHmac("sha256", secretKey).update(id, "utf8").digest("hex");
}

// The messages never include the value: it is a secret.
function checkSecretKey(secretKey: unknown): asserts secretKey is string {
  const problem = secretKeyProblem(secretKey);
  if (problem === "missing") {
    throw new TypeError(
      "Ottertrail: no secret key. Pass it to signUserId(), or set OTTERTRAIL_SECRET_KEY.",
    );
  }
  if (problem === "invalid") throw new TypeError(`Ottertrail: ${INVALID_SECRET_KEY}`);
}
