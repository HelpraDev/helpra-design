import { expect } from '@playwright/test';
import { z } from 'zod';

const errorSchema = z.object({ ok: z.literal(false), error: z.object({ code: z.string(), message: z.string(), details: z.unknown().optional() }) });

export function assertLoopbackOrigin(origin: string): void {
  const url = new URL(origin);
  expect(url.protocol).toBe('http:');
  expect(['127.0.0.1', 'localhost', '[::1]']).toContain(url.hostname);
  expect(url.username).toBe('');
  expect(url.password).toBe('');
  expect(url.pathname).toBe('/');
  expect(url.search).toBe('');
  expect(url.hash).toBe('');
}

export class ScenarioClient {
  constructor(readonly origin: string, private readonly token: string) {
    assertLoopbackOrigin(origin);
  }

  async request(path: string, input?: unknown, headers: Record<string, string> = {}): Promise<Response> {
    expect(path.startsWith('/api/')).toBe(true);
    const response = await fetch(new URL(path, this.origin), {
      method: input === undefined ? 'GET' : 'POST',
      headers: { Authorization: `Bearer ${this.token}`, ...(input === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
      ...(input === undefined ? {} : { body: JSON.stringify(input) }),
      signal: AbortSignal.timeout(30_000),
      redirect: 'error',
    });
    return response;
  }

  async operation<T>(name: string, input: unknown, schema: z.ZodType<T>): Promise<T> {
    expect(name).toMatch(/^design_[a-z_]+$/);
    const response = await this.request(`/api/operations/${name}`, input);
    const body: unknown = await response.json();
    if (!response.ok) {
      const failure = errorSchema.safeParse(body);
      throw new Error(`${name}: expected success, observed HTTP ${response.status}, code=${failure.success ? failure.data.error.code : 'invalid_error_envelope'}, message=${failure.success ? failure.data.error.message : 'invalid error envelope'}`);
    }
    return z.object({ ok: z.literal(true), data: schema }).parse(body).data;
  }

  async failure(name: string, input: unknown, status: number, codes: string[]): Promise<z.infer<typeof errorSchema>['error']> {
    const response = await this.request(`/api/operations/${name}`, input);
    if (response.ok) throw new Error(`${name}: expected rejection HTTP ${status}, observed successful HTTP ${response.status}`);
    const body = errorSchema.parse(await response.json());
    expect(response.status, `${name} status (code=${body.error.code}, message=${body.error.message})`).toBe(status);
    expect(codes, `${name} error code`).toContain(body.error.code);
    return body.error;
  }

  async resource(url: string): Promise<Uint8Array> {
    const target = new URL(url, this.origin);
    expect(target.origin).toBe(this.origin);
    expect(target.pathname.startsWith('/api/resources/')).toBe(true);
    const response = await this.request(target.pathname + target.search);
    expect(response.status).toBe(200);
    return new Uint8Array(await response.arrayBuffer());
  }
}
