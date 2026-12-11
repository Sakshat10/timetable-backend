export interface ApiSuccessResponse<T = unknown> {
  success: true;
  message: string;
  data: T;
}

export interface ApiErrorResponse {
  success: false;
  message: string;
  errors?: Record<string, string[]>;
  /** A stable machine-readable reason, present on access refusals (SCHOOL_SUSPENDED, SUBSCRIPTION_EXPIRED, PASSWORD_CHANGE_REQUIRED, ...). */
  code?: string;
}

export type ApiResponse<T = unknown> = ApiSuccessResponse<T> | ApiErrorResponse;
