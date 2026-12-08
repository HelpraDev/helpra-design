import type { z } from "zod";
import { listPageSchema, projectPageSize } from "../../contracts/external-account.js";
import type { AccountRequestOptions } from "../../ui/external/account-api.js";
import { ExternalAuthError } from "../../ui/external/api.js";
import type { Language } from "../../ui/workbenchI18n.js";

export type DemoRequest = AccountRequestOptions & {
  method: NonNullable<AccountRequestOptions["method"]>;
  query: URLSearchParams;
  language: Language;
};

export function rejectDemoAction(code = "operation_forbidden"): never {
  throw new ExternalAuthError(code);
}

export function demoInput<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  return result.success ? result.data : rejectDemoAction("invalid_input");
}

export function matchVersion(request: DemoRequest, current: { version: number }): void {
  if (request.headers?.["If-Match"] !== `"${current.version}"`) rejectDemoAction("account_conflict");
}

export function demoPage<T>(items: readonly T[], query: URLSearchParams) {
  const { offset } = demoInput(listPageSchema, { offset: Number(query.get("offset") ?? 0) });
  const end = offset + projectPageSize;
  return { items: items.slice(offset, end), nextOffset: end < items.length ? end : null };
}

export function daysFromNow(days: number): string {
  return new Date(Date.now() + days * 86_400_000).toISOString();
}
