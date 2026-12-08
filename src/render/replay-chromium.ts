import type { Browser, BrowserServer } from '@playwright/test';
import { findSystemChromium } from './system-chromium.js';

export interface ReplayChromium {
 browser: Browser;
 server: BrowserServer;
}

const STARTUP_TIMEOUT_MS = 12_000;
const CLOSE_TIMEOUT_MS = 1000;

export async function closesPromptly(closing: Promise<void>): Promise<boolean> {
 let timer: NodeJS.Timeout | undefined;
 try {
  return await Promise.race([
   closing.then(() => true, () => false),
   new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), CLOSE_TIMEOUT_MS); }),
  ]);
 } finally { clearTimeout(timer); }
}

export async function closeReplayChromium(server: BrowserServer): Promise<void> {
 const child = server.process();
 const exited = () => child.exitCode !== null || child.signalCode !== null;
 if (exited()) return;
 await closesPromptly(server.close());
 // The protocol can disconnect before the OS process exits. Only the owned
 // BrowserServer can force-kill its process tree and await its exit.
 if (!exited()) await server.kill();
}

export async function launchReplayChromium(args?: string[]): Promise<ReplayChromium> {
 const deadline = performance.now() + STARTUP_TIMEOUT_MS;
 const remaining = () => Math.max(1, deadline - performance.now());
 const { chromium } = await import('@playwright/test');
 const executablePath = await findSystemChromium();
 // Keep Playwright's control connection on loopback and retain its child-process handle.
 const start = (executablePath?: string) => chromium.launchServer({
  headless: true, host: '127.0.0.1', timeout: remaining(), args, executablePath,
 });
 let server: BrowserServer;
 try { server = await start(executablePath); }
 catch (error) {
  if (!executablePath || performance.now() >= deadline) throw error;
  server = await start();
 }
 try {
  const browser = await chromium.connect(server.wsEndpoint(), { timeout: remaining() });
  return { server, browser };
 } catch (error) {
  await closeReplayChromium(server);
  throw error;
 }
}
