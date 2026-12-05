import { afterEach, describe, expect, test, vi } from "vite-plus/test";

import { signUserId } from "../src/index.ts";

const KEY = `sk_${"0123456789abcdef".repeat(4)}`;
const SIGNATURE_42 = "f9ce1dc62773e0138b4971fbc75acaf0986230df854d6e38a0f2758850c4cb87";

// Calls it as JavaScript does, without the types' checks.
function signUntyped(userId: unknown, secretKey?: unknown): unknown {
  return Reflect.apply(signUserId, undefined, [userId, secretKey]);
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("test vectors", () => {
  test.each([
    ["42", SIGNATURE_42],
    ["user@example.com", "4a1777f1ad4fb8ee4b44e04b5081e89d8c75aabca731fa56ac80f0c2151f73f4"],
    ["Zoë 🦦", "2f8475f9513fbc564fd2780ed4a1b2d78af6c8ea0a549112310cdc2a87914982"],
  ])("%j", (userId, signature) => {
    expect(signUserId(userId, KEY)).toBe(signature);
  });

  test("a number is signed as its text", () => {
    expect(signUserId(42, KEY)).toBe(SIGNATURE_42);
  });

  test("the ID is trimmed first", () => {
    expect(signUserId("  42 ", KEY)).toBe(SIGNATURE_42);
    expect(signUserId("\t42\n", KEY)).toBe(SIGNATURE_42);
  });
});

describe("user ID", () => {
  test("accepts 200 characters, and refuses 201", () => {
    expect(signUserId("a".repeat(200), KEY)).toMatch(/^[0-9a-f]{64}$/);
    expect(() => signUserId("a".repeat(201), KEY)).toThrow(
      new TypeError("Ottertrail: the user ID must be 1 to 200 characters after trimming."),
    );
  });

  test("counts the length after trimming", () => {
    expect(signUserId(` ${"a".repeat(200)} `, KEY)).toBe(signUserId("a".repeat(200), KEY));
  });

  test.each(["", "   ", "\n\t"])("refuses an empty ID: %j", (userId) => {
    expect(() => signUserId(userId, KEY)).toThrow(/1 to 200 characters/);
  });

  test.each(["a\u0000b", "a\nb", "a\u007fb", "a\u009fb", "a\ud83db", "a\udca6"])(
    "refuses control characters and unpaired surrogates: %j",
    (userId) => {
      expect(() => signUserId(userId, KEY)).toThrow(
        new TypeError(
          "Ottertrail: the user ID must not contain control characters or unpaired surrogates.",
        ),
      );
    },
  );

  test.each([1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53])(
    "refuses a number that is not a safe integer: %s",
    (userId) => {
      expect(() => signUserId(userId, KEY)).toThrow(
        new TypeError("Ottertrail: a user ID that is a number must be a safe integer."),
      );
    },
  );

  test("accepts negative and zero safe integers", () => {
    expect(signUserId(0, KEY)).toBe(signUserId("0", KEY));
    expect(signUserId(-7, KEY)).toBe(signUserId("-7", KEY));
  });

  test.each([null, undefined, true, 42n, {}, ["42"]])(
    "refuses a value that is not a string or a number: %s",
    (userId) => {
      expect(() => signUntyped(userId, KEY)).toThrow(
        new TypeError("Ottertrail: the user ID must be a string or a number."),
      );
    },
  );
});

describe("secret key", () => {
  test("defaults to OTTERTRAIL_SECRET_KEY", () => {
    vi.stubEnv("OTTERTRAIL_SECRET_KEY", KEY);
    expect(signUserId("42")).toBe(SIGNATURE_42);
  });

  test("an argument wins over the environment", () => {
    vi.stubEnv("OTTERTRAIL_SECRET_KEY", `sk_${"f".repeat(64)}`);
    expect(signUserId("42", KEY)).toBe(SIGNATURE_42);
  });

  test("says when there is no key", () => {
    vi.stubEnv("OTTERTRAIL_SECRET_KEY", undefined);
    expect(() => signUserId("42")).toThrow(
      new TypeError(
        "Ottertrail: no secret key. Pass it to signUserId(), or set OTTERTRAIL_SECRET_KEY.",
      ),
    );
    vi.stubEnv("OTTERTRAIL_SECRET_KEY", "");
    expect(() => signUserId("42")).toThrow(/no secret key/);
  });

  const invalid = [
    KEY.slice(3), // without its prefix
    KEY.toUpperCase().replace("SK_", "sk_"),
    `${KEY}0`,
    KEY.slice(0, -1),
    `pk_${KEY.slice(3)}`,
    ` ${KEY}`,
    `${KEY}\n`,
    "sk_not-a-secret-key",
  ];

  test.each(invalid)("refuses an invalid key, and never prints it: %#", (key) => {
    let error: unknown;
    try {
      signUserId("42", key);
    } catch (caught) {
      error = caught;
    }
    if (!(error instanceof TypeError)) throw new Error("Expected a TypeError.");
    const { message, stack } = error;
    expect(message).toBe(
      "Ottertrail: the secret key is not valid. Use the project's secret key: sk_ followed by 64 lower-case hex characters.",
    );
    for (const text of [message, stack ?? "", String(error)]) {
      expect(text).not.toContain(key.trim());
      expect(text).not.toContain(key.slice(3, 20));
    }
  });

  test("an invalid key from the environment is not printed", () => {
    const key = `sk_${"g".repeat(64)}`;
    vi.stubEnv("OTTERTRAIL_SECRET_KEY", key);
    expect(() => signUserId("42")).toThrow(TypeError);
    expect(() => signUserId("42")).not.toThrow(key);
  });

  test("refuses a key that is not a string", () => {
    expect(() => signUntyped("42", 42)).toThrow(/secret key is not valid/);
  });

  test("an invalid user ID is reported before the key", () => {
    expect(() => signUserId("", "x")).toThrow(/user ID/);
  });
});
