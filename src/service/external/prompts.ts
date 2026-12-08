import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { externalError } from '../../contracts/external.js';

export type ExternalPrompts = ReturnType<typeof terminalPrompts>;

export function terminalPrompts(signal: AbortSignal) {
  let muted = false;
  const output = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      if (muted) callback();
      else process.stderr.write(chunk, callback);
    },
  });
  const reader = createInterface({ input: process.stdin, output, terminal: true, historySize: 0 });
  const interrupted = new AbortController();
  const pending = AbortSignal.any([signal, interrupted.signal]);
  reader.on('SIGINT', () => interrupted.abort());
  reader.on('close', () => interrupted.abort());
  return {
    async ask(prompt: string, hidden = false): Promise<string> {
      muted = hidden;
      if (hidden) process.stderr.write(prompt);
      try {
        const answer = await reader.question(hidden ? '' : prompt, { signal: pending });
        return hidden ? answer : answer.trim();
      } catch { throw externalError('external_setup_interrupted'); }
      finally {
        muted = false;
        if (hidden) process.stderr.write('\n');
      }
    },
    close: () => reader.close(),
  };
}
