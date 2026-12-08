import { register } from 'tsx/esm/api';

register();
await import('./render-index-worker.ts');
