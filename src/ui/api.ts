import { localized } from "./localizedCopy.js";
import { browserUiSession } from './browserUiSession.js';
import { uiSessionHeader } from '../contracts/ui-session.js';
import { z } from "zod";
import { ApiError } from "./ApiError.js";
import type { OperationName } from "../contracts/operations.js";
import type { BrowserHost } from './browserHost.js';
import type { ServiceIdentity } from "../contracts/service.types.js";

const controlFetch = { credentials: "omit", redirect: "error" } as const;

const envelopeSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), data: z.unknown() }),
  z.object({
    ok: z.literal(false),
    error: z.object({
      code: z.string(),
      message: z.string(),
      details: z.unknown().optional(),
    }),
  }),
]);

export type ClientOperationName = OperationName;

class HttpDesignClient {
  private session: ServiceIdentity | null = null;
  host?: BrowserHost;
  constructor(
    private readonly token = "",
    readonly origin = location.origin,
  ) {}

  private authHeaders(): Record<string, string> {
    return this.token ? { Authorization: `Bearer ${this.token}` } : {};
  }

  private get fetchOptions(): RequestInit {
    return this.session?.mode === "remote" ? { ...controlFetch, credentials: "same-origin" } : controlFetch;
  }

  get identity(): ServiceIdentity | null {
    return this.session;
  }

  can(name: ClientOperationName): boolean {
    const operations: readonly string[] | undefined = this.session?.operations;
    return operations?.includes(name) ?? false;
  }

  async identify(signal?: AbortSignal): Promise<ServiceIdentity> {
    let response: Response;
    try {
      response = await fetch(`${this.origin}/api/identity`, {
        ...controlFetch,
        ...(!this.token ? { credentials: "same-origin" as const } : {}),
        headers: this.authHeaders(),
        signal,
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new ApiError(
        "service_unavailable",
        localized("Нет связи с сервисом. Проверьте подключение к Helpra Design."),
      );
    }
    const envelope = envelopeSchema.safeParse(
      await response.json().catch(() => null),
    );
    if (!envelope.success)
      throw new ApiError(
        response.status === 401
          ? "unauthorized"
          : response.status === 403
            ? "forbidden"
            : response.status >= 500
              ? "service_unavailable"
              : "invalid_response",
        response.status >= 500
          ? localized("Сервис временно недоступен. Повторите попытку.")
          : localized("Не удалось определить режим сервиса."),
        undefined,
        response.status,
      );
    if (!envelope.data.ok)
      throw new ApiError(
        envelope.data.error.code,
        envelope.data.error.message,
        envelope.data.error.details,
        response.status,
      );
    const { identitySchema } = await import("./session.schemas.js");
    signal?.throwIfAborted();
    const identity = identitySchema.safeParse(envelope.data.data);
    if (!identity.success || identity.data.previewOrigin === this.origin)
      throw new ApiError(
        "invalid_response",
        localized("Сервис вернул недопустимый режим предпросмотра."),
        undefined,
        response.status,
      );
    this.session = identity.data;
    if (identity.data.mode === "local" && typeof window !== "undefined") {
      if (!this.host) {
        const { connectBrowserHost } = await import('./browserHost.js');
        signal?.throwIfAborted();
        this.host = await connectBrowserHost(identity.data.embedParentOrigin);
      }
      if (this.host) this.session = { ...identity.data, authMode: "electron_embed" };
    }
    return this.session;
  }

  async operation<T>(
    name: ClientOperationName,
    input: unknown,
    schema: z.ZodType<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    if (this.session && !this.can(name))
      throw new ApiError(
        "operation_forbidden",
        localized("Действие недоступно в этом режиме сервиса."),
      );
    let response: Response;
    try {
      response = await fetch(`${this.origin}/api/operations/${name}`, {
        ...this.fetchOptions,
        method: "POST",
        headers: {
          ...this.authHeaders(),
          ...(typeof window !== "undefined" && (name === "design_list_projects" || name === "design_save_ui_state")
            ? { [uiSessionHeader]: await browserUiSession() }
            : {}),
          "Content-Type": "application/json",
        },
        body: JSON.stringify(input),
        signal,
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new ApiError(
        "service_unavailable",
        localized("Нет связи с сервисом. Проверьте подключение к Helpra Design."),
      );
    }
    const parsed = envelopeSchema.safeParse(
      await response.json().catch(() => null),
    );
    if (!parsed.success)
      throw new ApiError(
        response.status === 401
          ? "unauthorized"
          : response.status === 403
            ? "forbidden"
            : response.status >= 500
              ? "service_unavailable"
              : "invalid_response",
        response.status >= 500
          ? localized("Сервис временно недоступен. Повторите попытку.")
          : localized("Сервис вернул ответ в неизвестном формате."),
        undefined,
        response.status,
      );
    if (!parsed.data.ok)
      throw new ApiError(
        parsed.data.error.code,
        parsed.data.error.message,
        parsed.data.error.details,
        response.status,
      );
    const data = schema.safeParse(parsed.data.data);
    if (!data.success)
      throw new ApiError(
        "invalid_response",
        localized("Не удалось прочитать результат %1.", name),
        data.error.issues,
        response.status,
      );
    return data.data;
  }

  async resource(url: string, signal?: AbortSignal): Promise<Blob> {
    const target = new URL(url, this.origin);
    if (
      target.origin !== this.origin ||
      !target.pathname.startsWith("/api/resources/")
    ) {
      throw new ApiError("invalid_resource", localized("Недопустимый адрес файла."));
    }
    const response = await fetch(target, {
      ...this.fetchOptions,
      headers: this.authHeaders(),
      signal,
    });
    if (!response.ok)
      throw new ApiError(
        "download_failed",
        localized("Не удалось получить файл. Повторите скачивание."),
      );
    return response.blob();
  }

  async download(url: string, name: string): Promise<void> {
    const blob = await this.resource(url);
    const objectUrl = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = objectUrl;
    link.download = name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
  }

  sourceExportUrl(url: string): string {
    const target = new URL(url, this.origin);
    if (
      target.origin !== this.origin || target.search || target.hash ||
      !/^\/api\/source-exports\/export-[a-f0-9]{64}\/\d{10,13}-[a-f0-9]{64}$/.test(target.pathname)
    ) throw new ApiError("invalid_resource", localized("Недопустимый адрес файла."));
    return target.href;
  }

  async requestJson<T>(
    path: string,
    init: { method: "GET" | "POST" | "DELETE"; body?: unknown; signal?: AbortSignal },
    schema: z.ZodType<T>,
  ): Promise<T> {
    const target = new URL(path, this.origin);
    if (target.origin !== this.origin || !target.pathname.startsWith("/api/"))
      throw new ApiError("invalid_resource", localized("Недопустимый адрес сервиса."));
    let response: Response;
    try {
      response = await fetch(target, {
        ...this.fetchOptions,
        method: init.method,
        headers: {
          ...this.authHeaders(),
          ...(typeof window !== "undefined" ? { [uiSessionHeader]: await browserUiSession() } : {}),
          ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
        signal: init.signal,
      });
    } catch (error) {
      if (init.signal?.aborted) throw error;
      throw new ApiError(
        "service_unavailable",
        localized("Нет связи с сервисом. Проверьте подключение к Helpra Design."),
      );
    }
    const parsed = envelopeSchema.safeParse(
      await response.json().catch(() => null),
    );
    if (!parsed.success)
      throw new ApiError(
        response.status === 401
          ? "unauthorized"
          : response.status === 403
            ? "forbidden"
            : response.status >= 500
              ? "service_unavailable"
              : "invalid_response",
        response.status >= 500
          ? localized("Сервис временно недоступен. Повторите попытку.")
          : localized("Сервис вернул ответ в неизвестном формате."),
        undefined,
        response.status,
      );
    if (!parsed.data.ok)
      throw new ApiError(
        parsed.data.error.code,
        parsed.data.error.message,
        parsed.data.error.details,
        response.status,
      );
    const data = schema.safeParse(parsed.data.data);
    if (!data.success)
      throw new ApiError(
        "invalid_response",
        localized("Не удалось прочитать ответ сервиса."),
        data.error.issues,
        response.status,
      );
    return data.data;
  }

  async watch(
    workingCopyId: string,
    onChange: (event?: unknown) => void,
    signal: AbortSignal,
  ): Promise<void> {
    const response = await fetch(
      `${this.origin}/api/events?workingCopyId=${encodeURIComponent(workingCopyId)}`,
      {
        ...this.fetchOptions,
        headers: this.authHeaders(),
        signal,
      },
    );
    if (!response.ok || !response.body)
      throw new ApiError(
        "service_unavailable",
        localized("Обновления проекта недоступны."),
      );
    const reader = response.body
      .pipeThrough(new TextDecoderStream())
      .getReader();
    let buffered = "";
    while (!signal.aborted) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffered += chunk.value;
      const events = buffered.split(/\r?\n\r?\n/);
      buffered = events.pop() ?? "";
      for (const event of events) {
        const dataLines = event
          .split(/\r?\n/)
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart());
        if (!dataLines.length) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(dataLines.join("\n")) as unknown;
        } catch {
          parsed = undefined;
        }
        onChange(parsed);
      }
    }
  }
}

export type DesignClient = Pick<HttpDesignClient, keyof HttpDesignClient>;
export const DesignClient = HttpDesignClient;

export function errorMessage(error: unknown): string {
  return error instanceof Error
    ? error.message
    : localized("Не удалось выполнить действие.");
}
