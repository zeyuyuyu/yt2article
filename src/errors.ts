import type { ApiErrorBody } from './shared/types';

/** An error whose message is safe to show to the user (in Chinese), with the HTTP status it maps to. */
export class AppError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 500,
  ) {
    super(message);
  }

  get body(): ApiErrorBody {
    return { code: this.code, message: this.message };
  }
}

export function toAppError(error: unknown): AppError {
  if (error instanceof AppError) return error;
  console.error('unexpected error', error);
  return new AppError('INTERNAL', '服务器出了点问题，请稍后重试。', 500);
}

/** RPC results from the Durable Object. Errors cross the RPC boundary as plain data, not as thrown classes. */
export type Result<T> = { ok: true; value: T } | { ok: false; status: number; error: ApiErrorBody };

export async function attempt<T>(work: () => Promise<T>): Promise<Result<T>> {
  try {
    return { ok: true, value: await work() };
  } catch (error) {
    const appError = toAppError(error);
    return { ok: false, status: appError.status, error: appError.body };
  }
}
