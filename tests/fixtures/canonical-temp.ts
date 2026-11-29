import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';

// Keep fixture paths identical to the paths returned by the filesystem.
// macOS uses /var aliases and Windows can supply a short 8.3 path.
const directory = realpathSync.native(tmpdir());
if (process.platform === 'win32') {
  process.env.TEMP = directory;
  process.env.TMP = directory;
} else {
  process.env.TMPDIR = directory;
}
