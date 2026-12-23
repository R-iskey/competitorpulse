export type ErrorCode =
  | "invalid_id"
  | "invalid_query"
  | "invalid_request"
  | "not_tracked"
  | "too_many_ids"
  | "simulator_failed"
  | "internal_error";

/** An error with a message for the user. */
export class ApiError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
  }
}
