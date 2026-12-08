import { buildScreensCommand } from '../src/service/cli/build-screens.js';

await buildScreensCommand(process.argv.slice(2));
