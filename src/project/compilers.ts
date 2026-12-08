import { createRequire } from 'node:module';
import type ts from 'typescript';

const require = createRequire(import.meta.url);
let compiler: typeof ts | undefined;

/** Source analysis is synchronous, but starting the editor does not need the compiler. */
export function loadTypeScript(): typeof ts {
  return compiler ??= require('typescript') as typeof ts;
}

let css: typeof import('lightningcss') | undefined;

export function cssCompiler(): typeof import('lightningcss') {
  return css ??= require('lightningcss') as typeof import('lightningcss');
}
