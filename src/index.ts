import { createHmac } from "node:crypto";

import { INVALID_SECRET_KEY, secretKeyProblem } from "./secret-key.ts";

const MAX_USER_ID = 200;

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

function cleanUserId(userId: unknown): string {
  let text: string;
  if (typeof userId === "string") {
    text = userId;
  } else if (typeof userId === "number") {
    if (!Number.isSafeInteger(userId)) {
      throw new TypeError("Ottertrail: a user ID that is a number must be a safe integer.");
    }
    text = String(userId);
  } else {
    throw new TypeError("Ottertrail: the user ID must be a string or a number.");
  }
  // The tracker trims the ID before it sends it, so the trimmed text is what the instance checks.
  const id = text.trim();
  if (id.length === 0 || id.length > MAX_USER_ID) {
    throw new TypeError(
      `Ottertrail: the user ID must be 1 to ${MAX_USER_ID} characters after trimming.`,
    );
  }
  if (/[\p{Cc}\p{Cs}]/u.test(id)) {
    throw new TypeError(
      "Ottertrail: the user ID must not contain control characters or unpaired surrogates.",
    );
  }
  return id;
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
