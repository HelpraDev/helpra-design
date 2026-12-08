import type { Dirent } from 'node:fs';
import type { opendir } from 'node:fs/promises';

export function observeDirectoryListing(open: typeof opendir, listed: (directory: string, entry: Dirent) => Promise<void>): typeof opendir {
  return new Proxy(open, {
    async apply(target: typeof opendir, _receiver, args: Parameters<typeof opendir>) {
      const directory = await target(...args);
      return {
        async *[Symbol.asyncIterator]() {
          for await (const entry of directory) {
            await listed(String(args[0]), entry);
            yield entry;
          }
        },
      };
    },
  });
}
