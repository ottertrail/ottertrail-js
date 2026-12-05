/** The variable that the secret key is read from. */
export const SECRET_KEY_VARIABLE = "OTTERTRAIL_SECRET_KEY";

const SECRET_KEY = /^sk_[0-9a-f]{64}$/;

export const INVALID_SECRET_KEY =
  "the secret key is not valid. Use the project's secret key: sk_ followed by 64 lower-case hex characters.";

/**
 * What is wrong with a secret key, if anything. The callers' messages never include the value: it
 * is a secret.
 */
export function secretKeyProblem(secretKey: unknown): "missing" | "invalid" | null {
  if (secretKey === undefined || secretKey === "") return "missing";
  if (typeof secretKey !== "string" || !SECRET_KEY.test(secretKey)) return "invalid";
  return null;
}
