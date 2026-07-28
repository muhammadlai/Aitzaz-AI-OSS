/**
 * Error taxonomy for the Nexus AI OS kernel.
 *
 * Every fault raised inside the kernel is a `KernelError`. It carries a stable
 * machine-readable `code`, an HTTP `status` for the edge transport layer, and
 * an optional `details` payload that is safe to return to the caller.
 */

export type KernelErrorCode =
  | 'E_BAD_REQUEST'
  | 'E_UNAUTHORIZED'
  | 'E_FORBIDDEN'
  | 'E_NOT_FOUND'
  | 'E_CONFLICT'
  | 'E_CAPABILITY_UNKNOWN'
  | 'E_CAPABILITY_DENIED'
  | 'E_QUOTA_EXCEEDED'
  | 'E_RATE_LIMITED'
  | 'E_PROCESS_STATE'
  | 'E_SYSCALL_FAILED'
  | 'E_TIMEOUT'
  | 'E_STORAGE'
  | 'E_INTERNAL';

const STATUS_BY_CODE: Record<KernelErrorCode, number> = {
  E_BAD_REQUEST: 400,
  E_UNAUTHORIZED: 401,
  E_FORBIDDEN: 403,
  E_NOT_FOUND: 404,
  E_CONFLICT: 409,
  E_CAPABILITY_UNKNOWN: 404,
  E_CAPABILITY_DENIED: 403,
  E_QUOTA_EXCEEDED: 429,
  E_RATE_LIMITED: 429,
  E_PROCESS_STATE: 409,
  E_SYSCALL_FAILED: 500,
  E_TIMEOUT: 504,
  E_STORAGE: 503,
  E_INTERNAL: 500,
};

export interface KernelErrorOptions {
  details?: Record<string, unknown>;
  cause?: unknown;
  /** Overrides the default HTTP status mapped from `code`. */
  status?: number;
}

export class KernelError extends Error {
  public readonly code: KernelErrorCode;
  public readonly status: number;
  public readonly details: Record<string, unknown>;

  constructor(code: KernelErrorCode, message: string, options: KernelErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'KernelError';
    this.code = code;
    this.status = options.status ?? STATUS_BY_CODE[code];
    this.details = options.details ?? {};
  }

  toJSON(): { code: KernelErrorCode; message: string; details: Record<string, unknown> } {
    return { code: this.code, message: this.message, details: this.details };
  }

  static badRequest(message: string, details?: Record<string, unknown>): KernelError {
    return new KernelError('E_BAD_REQUEST', message, { details });
  }

  static notFound(message: string, details?: Record<string, unknown>): KernelError {
    return new KernelError('E_NOT_FOUND', message, { details });
  }

  static unauthorized(message = 'Authentication required'): KernelError {
    return new KernelError('E_UNAUTHORIZED', message);
  }

  static forbidden(message: string, details?: Record<string, unknown>): KernelError {
    return new KernelError('E_FORBIDDEN', message, { details });
  }

  static internal(message: string, cause?: unknown): KernelError {
    return new KernelError('E_INTERNAL', message, { cause });
  }
}

/** Normalises any thrown value into a `KernelError`. */
export function toKernelError(err: unknown): KernelError {
  if (err instanceof KernelError) return err;
  if (err instanceof Error) return new KernelError('E_INTERNAL', err.message, { cause: err });
  return new KernelError('E_INTERNAL', 'Unknown kernel fault', { details: { raw: String(err) } });
}
