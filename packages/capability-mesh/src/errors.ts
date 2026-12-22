/**
 * CapabilityFailure —— CapabilityError 的可抛出形态。
 * 领域内部用异常传递失败，executor 边界统一捕获并转换为 CapabilityResult.failed。
 */
import type { CapabilityError, ErrorCategory } from "@agent-platform/contracts";

export class CapabilityFailure extends Error implements CapabilityError {
  readonly code: string;
  readonly category: ErrorCategory;
  readonly retryable: boolean;
  readonly detail?: unknown;

  constructor(init: {
    code: string;
    category: ErrorCategory;
    message: string;
    retryable?: boolean;
    detail?: unknown;
  }) {
    super(init.message);
    this.name = "CapabilityFailure";
    this.code = init.code;
    this.category = init.category;
    this.retryable = init.retryable ?? false;
    this.detail = init.detail;
  }

  toCapabilityError(): CapabilityError {
    return {
      code: this.code,
      category: this.category,
      message: this.message,
      retryable: this.retryable,
      ...(this.detail === undefined ? {} : { detail: this.detail }),
    };
  }
}

export function isCapabilityFailure(value: unknown): value is CapabilityFailure {
  return value instanceof CapabilityFailure;
}

/** 未知异常 → CapabilityError；CapabilityFailure 原样返回 */
export function toCapabilityError(
  error: unknown,
  fallback: { code: string; category: ErrorCategory; retryable: boolean },
): CapabilityError {
  if (isCapabilityFailure(error)) return error.toCapabilityError();
  const message = error instanceof Error ? error.message : String(error);
  return {
    code: fallback.code,
    category: fallback.category,
    message,
    retryable: fallback.retryable,
    detail: error instanceof Error ? error.stack : undefined,
  };
}
