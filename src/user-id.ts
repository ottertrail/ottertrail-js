const MAX_USER_ID = 200;

/** A user's ID as the instance takes it: trimmed, as the tracker trims it. */
export function cleanUserId(userId: unknown): string {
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
