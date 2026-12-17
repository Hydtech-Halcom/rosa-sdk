export interface RosaErrorBody {
  error: true;
  code: string;
  message: string;
}

export class RosaError extends Error {
  readonly code: string;
  readonly status: number;
  readonly upstreamStatus: number | undefined;

  constructor(
    message: string,
    code: string = "BAD_REQUEST",
    status = 400,
    upstreamStatus?: number,
  ) {
    super(message);
    this.name = "RosaError";
    this.code = code;
    this.status = status;
    this.upstreamStatus = upstreamStatus;
  }

  static badRequest(message = "Missing or malformed parameters"): RosaError {
    return new RosaError(message, "BAD_REQUEST", 400);
  }

  static unauthorized(message = "Invalid or missing API key"): RosaError {
    return new RosaError(message, "UNAUTHORIZED", 401);
  }

  static forbidden(message = "The action isn't permitted"): RosaError {
    return new RosaError(message, "FORBIDDEN", 403);
  }

  static notFound(message = "Unknown table or entry"): RosaError {
    return new RosaError(message, "NOT_FOUND", 404);
  }

  static confirmationRequired(
    message = "Action requires explicit confirmation. Retry with confirmed: true.",
  ): RosaError {
    return new RosaError(message, "CONFIRMATION_REQUIRED", 409);
  }

  static internal(message = "Unexpected server error"): RosaError {
    return new RosaError(message, "INTERNAL_ERROR", 500);
  }
}

export function rosaErrorBody(code: string, message: string): RosaErrorBody {
  return { error: true, code, message };
}

export function toRosaErrorResponse(error: unknown): {
  status: number;
  body: RosaErrorBody;
} {
  if (error instanceof RosaError) {
    return { status: error.status, body: rosaErrorBody(error.code, error.message) };
  }
  return {
    status: 500,
    body: rosaErrorBody("INTERNAL_ERROR", "Unexpected server error"),
  };
}
