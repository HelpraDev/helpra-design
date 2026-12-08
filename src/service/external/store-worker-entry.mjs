import { register } from 'tsx/esm/api';

// Register before loading the TypeScript graph. Node 24.0's worker entry loader does not resolve its .js specifiers.
register();
await import('./store-worker.ts');
