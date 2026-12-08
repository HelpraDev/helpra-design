import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import postcss from 'postcss';
import { normalizePath, type Plugin } from 'vite';

const tokensPath = normalizePath(fileURLToPath(import.meta.resolve('@helpra/ui/tokens.css')));
const stylesPath = normalizePath(fileURLToPath(import.meta.resolve('@helpra/ui/styles.css')));
const tokensModule = 'virtual:helpra-design/editor-tokens';
const resolvedTokensModule = '\0' + tokensModule;
const retiredIdentifier = /\b(?:mascot|hw|works-chat)(?:-[\w-]+)?\b/i;
const retiredChatClass = /\.helpra-(?:chat)-/i;
const upstreamMessageWidth = `var(--${['works', 'chat', 'max-width'].join('-')})`;

export function editorUiCss(source: string): string {
  const css = postcss.parse(source);
  css.walkRules(rule => {
    const selectors = rule.selectors.filter(selector => !retiredIdentifier.test(selector) && !retiredChatClass.test(selector));
    if (selectors.length === 0) rule.remove();
    else if (selectors.length < rule.selectors.length) rule.selectors = selectors;
  });
  css.walkAtRules(rule => {
    if (retiredIdentifier.test(rule.params) || retiredChatClass.test(rule.params)) rule.remove();
  });
  css.walkDecls(decl => {
    // Preserve the width of the generic message row with the dependency's default.
    decl.value = decl.value.replaceAll(upstreamMessageWidth, '760px');
    if (retiredIdentifier.test(decl.prop) || retiredIdentifier.test(decl.value)) decl.remove();
  });
  css.walkComments(comment => {
    if (retiredIdentifier.test(comment.text) || retiredChatClass.test(comment.text)) comment.remove();
  });
  return css.toString();
}

export function editorUiCssPlugin(): Plugin {
  return {
    name: 'helpra-design-editor-css',
    enforce: 'pre',
    resolveId(id) {
      return id === tokensModule ? resolvedTokensModule : null;
    },
    async load(id) {
      const isTokenText = id === resolvedTokensModule;
      const file = isTokenText ? tokensPath : id.split('?', 1)[0];
      if (file !== tokensPath && file !== stylesPath) return null;
      this.addWatchFile(file);
      const css = editorUiCss(await readFile(file, 'utf8'));
      return isTokenText ? `export default ${JSON.stringify(css)};` : css;
    },
  };
}
