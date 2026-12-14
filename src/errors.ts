/** The instance refused a request, or did not answer. */
export class OttertrailError extends Error {
  override readonly name: string = "OttertrailError";
  /** The HTTP status of the instance's answer. Undefined when it did not answer. */
  readonly status: number | undefined;
  /** The instance's error code, such as `unknown_key`. */
  readonly code: string | undefined;
  /** The instance's own message. */
  readonly serverMessage: string | undefined;

  constructor(
    message: string,
    answer: { status?: number; code?: string; serverMessage?: string; cause?: unknown } = {},
  ) {
    super(message, answer.cause === undefined ? undefined : { cause: answer.cause });
    this.status = answer.status;
    this.code = answer.code;
    this.serverMessage = answer.serverMessage;
  }
}

/**
 * The API client could not reach the instance, or the instance did not answer in time, after
 * every attempt. Its `status` and `code` are undefined.
 */
export class OttertrailNetworkError extends OttertrailError {
  override readonly name: string = "OttertrailNetworkError";
  /** True when the last attempt ended because the instance did not answer in time. */
  readonly timedOut: boolean;

  constructor(message: string, cause: unknown) {
    super(message, { cause });
    this.timedOut = cause instanceof Error && cause.name === "TimeoutError";
  }
}
