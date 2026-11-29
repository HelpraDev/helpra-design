export class ApiError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
    public readonly status?: number,
  ) {
    super(message);
  }
}

export function isAuthRejectionError(error: unknown): boolean {
  if (!(error instanceof ApiError)) return false;
  return error.status === 401 || error.status === 403;
}

export interface MissingDesignSystemInfo {
  systemId: string;
  repo?: string;
}

export function missingDesignSystemDetails(error: unknown): MissingDesignSystemInfo | null {
  if (!(error instanceof ApiError) || error.code !== "missing_design_system") return null;
  if (!error.details || typeof error.details !== "object") return null;
  const details = error.details as Record<string, unknown>;
  if (typeof details.systemId !== "string" || !details.systemId) return null;
  return {
    systemId: details.systemId,
    ...(typeof details.repo === "string" && details.repo ? { repo: details.repo } : {}),
  };
}
