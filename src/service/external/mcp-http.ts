import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import { DesignError } from '../../contracts/design-error.js';
import type { GuideBundle } from '../../contracts/guide.types.js';
import type { ResourceData } from '../../contracts/render.js';
import type { ExternalOperations } from './operations.js';
import { unavailableTarget } from './policy.js';
import { header } from './request.js';
import type { ResourceOwners } from './resource-owner.js';
import type { Revocation } from './revocation.js';
import type { ExternalSubjects, Subject } from './subjects.js';

interface Ports {
  subjects: ExternalSubjects; owners: ResourceOwners; operations: ExternalOperations; revocation: Revocation;
  guide(): Promise<GuideBundle>;
  resource(id: string, subject: Subject): Promise<ResourceData>;
}
interface Session {
  credentialId: string;
  stamp: string;
  transport: StreamableHTTPServerTransport;
  activeRequests: number;
  idleTimer?: ReturnType<typeof setTimeout>;
  close(): Promise<void>;
}
interface AccountCapacity {
  userId: string;
  // A reserved slot contains undefined until the transport initializes.
  stateful: Map<string, Session | undefined>;
  sessionlessPosts: number;
}
interface SessionSlot { id: string; account: AccountCapacity }

const sessionsPerAccount = 8;
const sessionlessPostsPerAccount = 16;
const sessionIdleMs = 20 * 60_000;

export class ExternalMcp {
  private accounts = new Map<string, AccountCapacity>();
  private retired = new Map<string, { credentialId: string; expires: number }>();
  private closed = false;
  constructor(private readonly ports: Ports) {}

  private async stamp(subject: Subject): Promise<string> {
    const { visible, permissions } = await this.ports.owners.index(subject);
    return JSON.stringify([subject.authEpoch, subject.globalRole, subject.scopes, permissions.sort(),
      visible.map(target => [target.workingCopyId, target.aclVersion])]);
  }

  private retire(id: string, subject: Subject): void {
    this.retired.set(id, { credentialId: subject.credentialId, expires: Date.now() + 15 * 60_000 });
    // Keep a bounded marker so the old session can receive a permission error without exposing it to other subjects.
    if (this.retired.size > 128) {
      const oldest = this.retired.keys().next().value;
      if (oldest) this.retired.delete(oldest);
    }
  }

  private async requireStamp(subject: Subject, stamp: string): Promise<void> {
    if (stamp !== await this.stamp(subject)) throw new DesignError('forbidden', 'MCP permissions changed. Start a new session.');
  }

  private accountCapacity(userId: string): AccountCapacity {
    const existing = this.accounts.get(userId);
    if (existing) return existing;
    const account: AccountCapacity = { userId, stateful: new Map(), sessionlessPosts: 0 };
    this.accounts.set(userId, account);
    return account;
  }

  private releaseAccount(account: AccountCapacity): void {
    if (!account.stateful.size && !account.sessionlessPosts) this.accounts.delete(account.userId);
  }

  private releaseSlot({ account, id }: SessionSlot): void {
    if (account.stateful.delete(id)) this.releaseAccount(account);
  }

  private finishRequest({ account, id }: SessionSlot, session: Session): void {
    if (--session.activeRequests !== 0 || account.stateful.get(id) !== session) return;
    // Move the idle session to the end so admission can find the oldest idle slot.
    account.stateful.delete(id);
    account.stateful.set(id, session);
    session.idleTimer = setTimeout(() => { void session.close().catch(() => {}); }, sessionIdleMs);
    session.idleTimer.unref();
  }

  async handle(request: IncomingMessage, response: ServerResponse, readBody: () => Promise<unknown>): Promise<void> {
    if (this.closed) throw new DesignError('service_unavailable', 'MCP server is shutting down.');
    const subject = await this.ports.subjects.authenticate(request, 'mcp');
    const id = header(request, 'mcp-session-id');
    if (id !== undefined) return this.resume(request, response, readBody, subject, id);
    if (request.method !== 'POST') throw unavailableTarget();
    const account = this.accountCapacity(subject.userId);
    if (account.sessionlessPosts >= sessionlessPostsPerAccount) {
      throw new DesignError('resource_limit', 'This account has too many MCP requests in progress.');
    }
    account.sessionlessPosts++;
    try {
      const input = await readBody();
      const { InitializeRequestSchema } = await import('@modelcontextprotocol/sdk/types.js');
      if (InitializeRequestSchema.safeParse(input).success) await this.initialize(request, response, subject, input, account);
      else await this.open(request, response, subject, input);
    } finally {
      account.sessionlessPosts--;
      this.releaseAccount(account);
    }
  }

  private async resume(request: IncomingMessage, response: ServerResponse, readBody: () => Promise<unknown>,
    subject: Subject, id: string): Promise<void> {
    const account = this.accounts.get(subject.userId);
    const session = account?.stateful.get(id);
    if (!account || !session) {
      const retired = this.retired.get(id);
      if (retired && retired.credentialId === subject.credentialId && retired.expires > Date.now()) {
        throw new DesignError('forbidden', 'MCP permissions changed. Start a new session.');
      }
      throw unavailableTarget();
    }
    if (session.credentialId !== subject.credentialId) throw unavailableTarget();
    session.activeRequests++;
    clearTimeout(session.idleTimer);
    session.idleTimer = undefined;
    try {
      try { await this.requireStamp(subject, session.stamp); }
      catch (error) {
        this.retire(id, subject);
        await session.close();
        throw error;
      }
      await session.transport.handleRequest(request, response, request.method === 'POST' ? await readBody() : undefined);
    } finally {
      this.finishRequest({ id, account }, session);
    }
  }

  private async initialize(request: IncomingMessage, response: ServerResponse, subject: Subject, input: unknown,
    account: AccountCapacity): Promise<void> {
    const { stateful } = account;
    const full = stateful.size >= sessionsPerAccount;
    const oldestIdle = full ? [...stateful.values()].find(session => session?.idleTimer) : undefined;
    if (full && !oldestIdle) throw new DesignError('resource_limit', 'This account has too many active MCP sessions.');
    const slot = { id: randomUUID(), account };
    stateful.set(slot.id, undefined);
    try {
      if (oldestIdle) await oldestIdle.close();
      await this.open(request, response, subject, input, slot);
    } finally {
      if (!stateful.get(slot.id)) this.releaseSlot(slot);
    }
  }

  private async open(request: IncomingMessage, response: ServerResponse, subject: Subject, input: unknown, slot?: SessionSlot) {
    const { subjects, operations, guide, resource, revocation } = this.ports;
    const stamp = await this.stamp(subject);
    if (this.closed) throw new DesignError('service_unavailable', 'MCP server is shutting down.');
    let stop = () => {};
    let session: Session | undefined;
    const requireCurrent = async () => {
      const fresh = await subjects.refresh(subject, 'mcp');
      await this.requireStamp(fresh, stamp);
      return fresh;
    };
    const authorized = async <T>(run: (fresh: Subject) => Promise<T>) => {
      const result = await run(await requireCurrent());
      await requireCurrent();
      return result;
    };
    const [{ createMcpServer }, { StreamableHTTPServerTransport }] = await Promise.all([
      import('../mcp.js'), import('@modelcontextprotocol/sdk/server/streamableHttp.js'),
    ]);
    const server = createMcpServer({
      guide: () => authorized(fresh => {
        if (!fresh.scopes.includes('read')) throw new DesignError('forbidden', 'Reading MCP resources requires the read scope.');
        return guide();
      }),
      listOperations: () => authorized(fresh => operations.list(fresh)),
      execute: async (name, input, signal) => {
        const fresh = await requireCurrent();
        const result = await operations.execute(name, input, fresh, undefined, signal);
        // A permitted write can itself change project visibility. Operation reads fence project rights before returning.
        await subjects.refresh(fresh, 'mcp');
        return result;
      },
      // In JSON mode the SDK suppresses the cancelled tool response but
      // keeps its HTTP waiter. Settle it and release the request mapping.
      onCancelled: id => transport.send({ jsonrpc: '2.0', id,
        error: { code: ErrorCode.ConnectionClosed, message: 'Request cancelled' } }).catch(() => undefined),
      resource: id => authorized(fresh => resource(id, fresh)),
    }, { stateless: true, external: true });
    const release = () => {
      stop();
      clearTimeout(session?.idleTimer);
      if (slot) this.releaseSlot(slot);
    };
    const close = async () => {
      release();
      await server.close();
    };
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: slot ? () => slot.id : undefined,
      enableJsonResponse: true,
      keepAliveMs: 8000,
      onsessioninitialized: id => {
        if (this.closed || !slot) return;
        session = { credentialId: subject.credentialId, stamp, transport, activeRequests: 1, close };
        slot.account.stateful.set(id, session);
        stop = revocation.track(async () => { await requireCurrent(); }, error => {
          if (error instanceof DesignError && error.code === 'forbidden') this.retire(id, subject);
          void close().catch(() => {});
        });
      },
      onsessionclosed: release,
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(request, response, input);
    } finally {
      if (slot && session && !this.closed) this.finishRequest(slot, session);
      else await close();
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    this.retired.clear();
    const sessions = [...this.accounts.values()].flatMap(account => [...account.stateful.values()]);
    await Promise.all(sessions.map(session => session?.close()));
  }
}
