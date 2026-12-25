export type SignInState = "expired" | "kept" | "renewed";

export interface PluginErrorOptions {
  retryAfter?: number;
  signIn?: SignInState;
  category?: string;
  blockers?: string[];
  details?: unknown;
}

export class PluginError extends Error {
  readonly code: string;
  readonly status: number;
  readonly retryAfter?: number;
  readonly signIn?: SignInState;
  readonly category?: string;
  readonly blockers?: string[];
  readonly details?: unknown;

  constructor(code: string, status = 500, message = code, options: PluginErrorOptions = {}) {
    super(message);
    this.name = "PluginError";
    this.code = code;
    this.status = status;
    this.retryAfter = options.retryAfter;
    this.signIn = options.signIn;
    this.category = options.category;
    this.blockers = options.blockers;
    this.details = options.details;
  }
}

export function failure(code: string, status = 500, message?: string, options?: PluginErrorOptions): PluginError {
  return new PluginError(code, status, message ?? code, options);
}

export function isPluginError(value: unknown): value is PluginError {
  return value instanceof PluginError;
}
