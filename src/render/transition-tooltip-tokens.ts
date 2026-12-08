// Scope the public theme tokens to one internal overlay, leaving the authored page untouched.
export function transitionTooltipTokens(css: string): string {
  const surface = '[data-helpra-transition-tooltip]';
  return ['dark', 'light'].map(theme => {
    const declarations = css.match(new RegExp(`\\[data-theme="${theme}"\\]\\s*\\{([^}]+)\\}`))?.[1] ?? '';
    const tokens = ['shadow-lift', 'ink', 'float-bg'].map(name => {
      const declaration = declarations.match(new RegExp(`--${name}:[^;]+;`))?.[0];
      if (!declaration) throw new Error(`Missing @helpra/ui token --${name} in the ${theme} theme`);
      return declaration;
    });
    const selector = theme === 'dark' ? surface : `${surface}[data-theme="light"]`;
    return `${selector} { ${tokens.join(' ')} }`;
  }).join('\n');
}
