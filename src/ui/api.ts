import { previewLeasePath, previewSessionHeader, type PreviewLeaseInput } from '../contracts/preview-lease.js';
import { localized } from "./localizedCopy.js";
import { orcaBrowserHeaders, rememberOrcaPageProof } from './orcaBrowserContext.js';
import { browserUiSession } from './browserUiSession.js';
import { uiSessionHeader } from '../contracts/ui-session.js';
import { agentContractHeader, agentRuntimeStatusHeader, agentSelectionScopeHeader } from '../contracts/agent-delivery.js';
import { sessionIdeHeader, type SessionIde } from '../contracts/agent-providers.js';
import { z } from "zod";
import { ApiError } from "./ApiError.js";
import type { OperationName } from "../contracts/operations.js";
import type { BrowserHost } from './browserHost.js';
import type { ServiceIdentity } from "../contracts/service.types.js";
import type { ProjectCapabilities } from "../contracts/external-access.js";
import { identitySchema } from "./session.schemas.js";
import { ExternalEditorSignals } from './external/editor-events.js';
import { protectedExternalFetch, reportExternalSessionProblem } from './external/session-transport.js';
import { readEventStream } from './event-stream.js';
import { editorTopologyPath } from '../contracts/editor-topology.js';
import { editorEventPath } from '../contracts/external-editor-events.js';
import { editorEventChannel, subscribeEditorEvents } from './editor-event-subscribe.js';
import type { EventChannel } from './editor-event-hub.js';
import { recordGitHubStarValueAction } from './githubStarPrompt.js';
import { InFlightDeduplicator, invalidateAllInFlightReads } from './inFlightDedupe.js';
import { ServiceClock } from './service-clock.js';
import { isScopedAgentTargetsPath } from './agentDeliveryRoutes.js';

const controlFetch = { credentials: "omit", redirect: "error" } as const;
const dedupableReadOperations = new Set<ClientOperationName>([
  "design_list_projects",
  "design_list_design_systems",
  "design_list_recents",
  "design_list_workflow_statuses",
  "design_list_annotations",
  "design_list_screen_transitions",
]);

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

const valueOperations = new Set<ClientOperationName>([
  'design_create_artboard', 'design_duplicate_artboard', 'design_create_comment',
]);

function isValueOperation(name: ClientOperationName, input: unknown): boolean {
  if (valueOperations.has(name)) return true;
  return name === 'design_reply_comment' && typeof input === 'object' && input !== null && !('editMessageId' in input);
}

class HttpDesignClient {
  private session: ServiceIdentity | null = null;
  private previewSession?: string;
  private refreshingPreviewSession?: Promise<ServiceIdentity>;
  private serviceClock = new ServiceClock();
  private eventChannel?: Promise<EventChannel | undefined>;
  private readonly inFlightReads = new InFlightDeduplicator();
  host?: BrowserHost;
  constructor(
    private readonly token = "",
    readonly origin = location.origin,
    private readonly csrfToken?: string,
    readonly projectAccess?: ProjectCapabilities,
    readonly personalOwnerId?: string,
    readonly externalEvents = csrfToken ? new ExternalEditorSignals() : undefined,
  ) {}

  forProject?(capabilities: ProjectCapabilities): DesignClient {
    if (!this.csrfToken) return this;
    const scoped = new HttpDesignClient("", this.origin, this.csrfToken, capabilities, this.personalOwnerId, this.externalEvents);
    scoped.session = this.session;
    scoped.serviceClock = this.serviceClock;
    return scoped;
  }

  get serviceTime(): number | undefined {
    return this.serviceClock.time;
  }

  private async readEnvelope(response: Response) {
    const received = this.serviceClock.receive();
    this.serviceClock.observeHeaders(response, received);
    const parsed = envelopeSchema.safeParse(await response.json().catch(() => null));
    if (parsed.success && !parsed.data.ok) this.serviceClock.observeError(response.status, received, parsed.data.error);
    return parsed;
  }

  private authHeaders(): Record<string, string> {
    if (this.csrfToken) return { "X-CSRF-Token": this.csrfToken };
    return this.token ? { Authorization: `Bearer ${this.token}` } : {};
  }

  private previewHeaders(): Record<string, string> {
    return this.previewSession ? { [previewSessionHeader]: this.previewSession } : {};
  }

  private get fetchOptions(): RequestInit {
    return this.csrfToken || this.session?.mode === "remote" ? { ...controlFetch, credentials: "same-origin" } : controlFetch;
  }

  private fetch(input: RequestInfo | URL, init: RequestInit): Promise<Response> {
    return this.csrfToken ? protectedExternalFetch(input, init, this.csrfToken) : fetch(input, init);
  }

  useIdentity(identity: ServiceIdentity): void {
    if (identity.previewOrigin === this.origin) throw new ApiError('invalid_response', localized('Сервис вернул недопустимый режим предпросмотра.'));
    this.session = identity;
  }

  sessionProblem(problem: 'expired' | 'changed'): void {
    if (this.csrfToken) reportExternalSessionProblem(this.csrfToken, problem);
  }

  get identity(): ServiceIdentity | null {
    return this.session;
  }

  can(name: ClientOperationName): boolean {
    const operations: readonly string[] | undefined = this.projectAccess?.operations ?? this.session?.operations;
    return operations?.includes(name) ?? false;
  }

  async identify(signal?: AbortSignal): Promise<ServiceIdentity> {
    let response: Response;
    try {
      response = await this.fetch(`${this.origin}/api/identity`, {
        ...controlFetch,
        ...(!this.token ? { credentials: "same-origin" as const } : {}),
        headers: { ...this.authHeaders(), ...this.previewHeaders() },
        signal,
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new ApiError(
        "service_unavailable",
        localized("Нет связи с сервисом. Проверьте подключение к Helpra Design."),
      );
    }
    const envelope = await this.readEnvelope(response);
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
    if (identity.data.mode === "local") this.previewSession = response.headers.get(previewSessionHeader) ?? undefined;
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
    const body = JSON.stringify(input);
    if (!dedupableReadOperations.has(name)) {
      invalidateAllInFlightReads();
      try {
        return await this.executeOperation(name, input, body, schema, signal);
      } finally {
        // Also invalidate across sibling session clients on settlement so any read started
        // while this write was pending cannot be joined by a subsequent read after completion.
        invalidateAllInFlightReads();
      }
    }
    const key = `${name}:${body}`;
    const { data: raw, status } = await this.inFlightReads.run(
      key,
      (sharedSignal) => this.fetchOperationData(name, body, sharedSignal),
      signal,
    );
    const data = schema.safeParse(raw);
    if (!data.success)
      throw new ApiError(
        "invalid_response",
        localized("Не удалось прочитать результат %1.", name),
        data.error.issues,
        status,
      );
    return data.data;
  }

  async updateDisplayLease(input: PreviewLeaseInput): Promise<number> {
    const send = () => this.fetch(this.origin + previewLeasePath, {
      ...this.fetchOptions, method: 'POST', keepalive: true,
      headers: { ...this.authHeaders(), ...this.previewHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
    const response = await send();
    if (response.status === 401 && !input.release && this.session?.mode === 'local' && !this.token) {
      this.refreshingPreviewSession ??= this.identify().finally(() => { this.refreshingPreviewSession = undefined; });
      await this.refreshingPreviewSession;
      return (await send()).status;
    }
    if (response.status === 404) {
      const result = await this.readEnvelope(response);
      if (!result.success || result.data.ok || result.data.error.code !== 'render_not_found') return 403;
    }
    return response.status;
  }

  async editorTopology<T>(input: { workingCopyId: string; contentRevision: string; offset: number }, schema: z.ZodType<T>, signal?: AbortSignal): Promise<T> {
    const result = await this.fetchOperationData("design_get_context", JSON.stringify(input), signal, editorTopologyPath);
    return schema.parse(result.data);
  }

  private async fetchOperationData(
    name: ClientOperationName,
    body: string,
    signal?: AbortSignal,
    route = `/api/operations/${name}`,
  ): Promise<{ data: unknown; status: number }> {
    let response: Response;
    try {
      response = await this.fetch(`${this.origin}${route}`, {
        ...this.fetchOptions,
        method: "POST",
        headers: {
          ...this.authHeaders(),
          ...(typeof window !== "undefined" && (name === "design_list_projects" || name === "design_save_ui_state")
            ? { [uiSessionHeader]: await browserUiSession() }
            : {}),
          "Content-Type": "application/json",
        },
        body,
        signal,
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new ApiError(
        "service_unavailable",
        localized("Нет связи с сервисом. Проверьте подключение к Helpra Design."),
      );
    }
    const parsed = await this.readEnvelope(response);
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
    return { data: parsed.data.data, status: response.status };
  }

  private async executeOperation<T>(
    name: ClientOperationName,
    input: unknown,
    body: string,
    schema: z.ZodType<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    const { data: raw, status } = await this.fetchOperationData(name, body, signal);
    const data = schema.safeParse(raw);
    if (!data.success)
      throw new ApiError(
        "invalid_response",
        localized("Не удалось прочитать результат %1.", name),
        data.error.issues,
        status,
      );
    if (!signal?.aborted && isValueOperation(name, input)) recordGitHubStarValueAction(this.session?.mode);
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
    const response = await this.fetch(target, {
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
      !(this.csrfToken ? /^\/api\/source-exports\/export-[a-f0-9]{64}\/external-[A-Za-z0-9_-]{43}$/ :
        /^\/api\/source-exports\/export-[a-f0-9]{64}\/\d{10,13}-[a-f0-9]{64}$/).test(target.pathname)
    ) throw new ApiError("invalid_resource", localized("Недопустимый адрес файла."));
    return target.href;
  }

  async requestJson<T>(
    path: string,
    init: { method: "GET" | "POST" | "PUT" | "DELETE"; body?: unknown; signal?: AbortSignal; agentContract?: 2;
      agentRuntimeStatus?: 1 | 2; sessionIde?: SessionIde; revalidate?: boolean; followCurrent?: boolean },
    schema: z.ZodType<T>,
  ): Promise<T> {
    const target = new URL(path, this.origin);
    if (target.origin !== this.origin || !target.pathname.startsWith("/api/"))
      throw new ApiError("invalid_resource", localized("Недопустимый адрес сервиса."));
    const isWrite = init.method !== "GET";
    if (isWrite) invalidateAllInFlightReads();
    try {
      let response: Response;
      let orcaHeaders: Record<string, string> = {};
      try {
        if (this.identity?.mode === "local" && typeof window !== "undefined") {
          const discovery = !isWrite && isScopedAgentTargetsPath(target.pathname);
          orcaHeaders = await orcaBrowserHeaders(init.followCurrent, this.host?.snapshot().host, discovery);
        }
        response = await this.fetch(target, {
          ...this.fetchOptions,
          method: init.method,
          headers: {
            ...this.authHeaders(),
            ...(typeof window !== "undefined" ? { [uiSessionHeader]: await browserUiSession() } : {}),
            ...orcaHeaders,
            ...(init.agentContract === 2 ? { [agentContractHeader]: "2" } : {}),
            ...(init.agentRuntimeStatus ? { [agentRuntimeStatusHeader]: String(init.agentRuntimeStatus) } : {}),
            ...(init.agentRuntimeStatus === 2 ? { [agentSelectionScopeHeader]: "1" } : {}),
            ...(init.sessionIde ? { [sessionIdeHeader]: init.sessionIde } : {}),
            ...(init.revalidate ? { "Cache-Control": "no-cache" } : {}),
            ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
          },
          ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
          signal: init.signal,
        });
      } catch (error) {
        rememberOrcaPageProof(undefined, orcaHeaders);
        if (init.signal?.aborted) throw error;
        throw new ApiError(
          "service_unavailable",
          localized("Нет связи с сервисом. Проверьте подключение к Helpra Design."),
        );
      }
      rememberOrcaPageProof(response, orcaHeaders);
      const parsed = await this.readEnvelope(response);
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
    } finally {
      if (isWrite) invalidateAllInFlightReads();
    }
  }

  watch(workingCopyId: string | undefined, receive: (event: unknown) => void, status: (open: boolean) => void): () => void {
    const kind = this.csrfToken ? 'external' : this.session?.authMode ?? 'local';
    const credential = this.csrfToken ?? this.token;
    this.eventChannel ??= editorEventChannel(this.origin, kind, credential);
    return subscribeEditorEvents(this.eventChannel, JSON.stringify([this.origin, kind, credential]),
      this.openEventStream, { scope: workingCopyId ?? null, receive, status });
  }

  private openEventStream = async (
    copies: readonly string[],
    onChange: (event?: unknown) => void,
    signal: AbortSignal,
    onOpen?: () => void,
  ): Promise<void> => {
    const query = new URLSearchParams();
    for (const copy of copies.length ? copies : ['']) query.append('workingCopyIds', copy);
    const opening = new AbortController();
    const timeout = setTimeout(() => opening.abort(), 12_000);
    const response = await this.fetch(`${this.origin}${editorEventPath}?${query}`, {
      ...this.fetchOptions, headers: this.authHeaders(), signal: AbortSignal.any([signal, opening.signal]),
    }).finally(() => clearTimeout(timeout));
    if (!response.ok || !response.body)
      throw new ApiError(
        response.headers.get('X-Helpra-Session-Refresh') === 'csrf' ? 'session_changed' : 'service_unavailable',
        localized("Обновления проекта недоступны."),
        undefined,
        response.status,
      );
    if (!signal.aborted) onOpen?.();
    await readEventStream(response.body, signal, onChange, true);
  };
}

type OptionalClientMembers = 'updateDisplayLease' | 'externalEvents' | 'useIdentity' | 'sessionProblem' | 'serviceTime' | 'editorTopology';
export type DesignClient = Omit<Pick<HttpDesignClient, keyof HttpDesignClient>, OptionalClientMembers> &
  Partial<Pick<HttpDesignClient, OptionalClientMembers>>;
export const DesignClient = HttpDesignClient;

const projectErrorCopy = new Map<string, Parameters<typeof localized>[0]>([
  ['A project with this name already exists.', 'Проект с таким названием уже существует.'],
  ['Folder not found.', 'Папка не найдена.'],
  ['A repository URL or absolute local path is required', 'Укажите URL репозитория или абсолютный локальный путь.'],
  ['Repository address is invalid', 'Некорректный адрес репозитория.'],
  ['Repository protocol or embedded credentials are unsupported', 'Протокол репозитория или встроенные учётные данные не поддерживаются.'],
  ['A file repository must be local', 'Файловый репозиторий должен быть локальным.'],
  ['Configured Git credential helpers could not be read', 'Не удалось прочитать настройки учётных данных Git.'],
  ['Clone destination must be an absolute directory', 'Укажите абсолютный путь к папке назначения.'],
  ['Branch name is invalid', 'Некорректное имя ветки.'],
  ['Clone destination must be absent or empty', 'Папка назначения должна быть пустой или ещё не существовать.'],
  ['Repository clone failed; check repository access and destination', 'Не удалось клонировать репозиторий. Проверьте доступ и папку назначения.'],
  ['Portable Git projects cannot contain private state, symlinks or submodules', 'Переносимый Git-проект не может содержать приватное состояние, символические ссылки или подмодули.'],
  ['Design subdirectory must be a directory', 'Подпапка дизайна должна быть директорией.'],
  ['Source file exceeds 64 MiB limit', 'Размер файла проекта превышает 64 МиБ.'],
  ['Saved manifest differs from the registered project', 'Описание проекта в снимке отличается от зарегистрированного проекта.'],
  ['Design system browser configuration is invalid JSON', 'В конфигурации просмотра дизайн-системы некорректный JSON.'],
  ['Canonical document leaves saved system', 'Документ находится за пределами сохранённой дизайн-системы.'],
]);

const storageErrorCopy = new Map<string, Parameters<typeof localized>[0]>([
  ['export_storage_busy', 'В хранилище недостаточно места для снимка проекта или экспорта.'],
  ['snapshot_unavailable', 'Снимок ревизии проекта недоступен.'],
  ['original_capture_unavailable', 'Исходное изображение замечания недоступно.'],
  ['resource_limit', 'Достигнут лимит ресурсов для этой операции.'],
]);

export function errorMessage(error: unknown): string {
  if (!(error instanceof Error)) return localized("Не удалось выполнить действие.");
  const copy = (error instanceof ApiError ? storageErrorCopy.get(error.code) : undefined) ?? projectErrorCopy.get(error.message);
  return copy ? localized(copy) : error.message;
}
