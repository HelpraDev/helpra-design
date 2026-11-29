import { DesignError } from '../contracts/common.js';
import { executeViteBuild, type ViteBuildParams } from './vite-build.js';

export interface ViteWorkerRequest {
  readonly id: number;
  readonly params: ViteBuildParams;
}

export type ViteWorkerResponse =
  | { readonly id: number; readonly ok: true }
  | { readonly id: number; readonly ok: false; readonly code?: string; readonly message: string };

process.on('disconnect', () => {
  process.exit(0);
});

process.on('message', (message: ViteWorkerRequest) => {
  void (async () => {
    try {
      await executeViteBuild(message.params);
      const reply: ViteWorkerResponse = { id: message.id, ok: true };
      process.send?.(reply);
    } catch (error) {
      const reply: ViteWorkerResponse =
        error instanceof DesignError
          ? { id: message.id, ok: false, code: error.code, message: error.message }
          : { id: message.id, ok: false, message: error instanceof Error ? error.message : 'Controlled preview build failed.' };
      process.send?.(reply);
    }
  })();
});
