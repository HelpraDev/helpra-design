import { readFileSync } from 'node:fs';
import { transitionTooltipTokens } from './transition-tooltip-tokens.js';

export const runtimeTooltipTokens = transitionTooltipTokens(
  readFileSync(new URL(import.meta.resolve('@helpra/ui/tokens.css')), 'utf8'),
);
