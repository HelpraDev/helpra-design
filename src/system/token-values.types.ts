import type { TOKEN_TYPES } from './token-values.constants.js';

export type TokenType = typeof TOKEN_TYPES[number];
export type TokenValue = number | string | string[] | number[] | Record<string, unknown>[] | Record<string, unknown>;
