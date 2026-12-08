import type { createCaptureCssSyntax } from './runtime-capture-css-syntax.js';

type InlineDeclarations = (css: string, base: string) => Promise<string>;
type ProgressCopies = ReadonlyMap<HTMLProgressElement, HTMLProgressElement>;
type FrozenProperty = { value: string; base: string };
type CaptureVariable = { name: string; base: string; alias: string; copies: Map<HTMLProgressElement, HTMLProgressElement> };
type VariableBinding = { variable: CaptureVariable; source: HTMLProgressElement; copy: HTMLProgressElement };

// The native progress pseudo-elements cannot be read through getComputedStyle.
export function createCaptureProgress(syntax: ReturnType<typeof createCaptureCssSyntax>, inlineImages: InlineDeclarations) {
  const frozenProperties = new Map<HTMLProgressElement, Map<string, FrozenProperty>>();
  const variables = new Map<string, Map<string, CaptureVariable>>();
  const bindings: VariableBinding[] = [];
  const dependencies = new Map<string, Set<string>>();
  const urlVariables = new Set<string>();
  let nextVariable = 0;

  function variableFor(name: string, base: string): CaptureVariable {
    const byBase = variables.get(name) ?? new Map<string, CaptureVariable>();
    const existing = byBase.get(base);
    if (existing) return existing;
    const variable = { name, base, alias: `--helpra-snapshot-url-${nextVariable++}`, copies: new Map<HTMLProgressElement, HTMLProgressElement>() };
    byBase.set(base, variable);
    variables.set(name, byBase);
    return variable;
  }

  function bindVariable(variable: CaptureVariable, source: HTMLProgressElement, copy: HTMLProgressElement) {
    if (variable.copies.has(source)) return;
    variable.copies.set(source, copy);
    bindings.push({ variable, source, copy });
  }

  function replaceVariables(css: string, rename: (name: string) => string) {
    return syntax.rewriteVariables(css, rename);
  }

  function readDependencies(name: string, value: string) {
    if (/\burl\(/i.test(value)) urlVariables.add(name);
    const names = dependencies.get(name) ?? new Set<string>();
    syntax.rewriteVariables(value, reference => { names.add(reference); return reference; });
    dependencies.set(name, names);
  }

  function resolveBindings() {
    const computed = new Map<HTMLProgressElement, CSSStyleDeclaration>();
    const values: { variable: CaptureVariable; copy: HTMLProgressElement; value: string }[] = [];
    // Walk the graph iteratively. Each source/variable pair is queued once, including cycles.
    for (const { variable, source, copy } of bindings) {
      const style = computed.get(source) ?? getComputedStyle(source);
      computed.set(source, style);
      const value = style.getPropertyValue(variable.name);
      if (value) {
        values.push({ variable, copy, value });
        if (/\burl\(/i.test(value)) urlVariables.add(variable.name);
      }
      for (const name of dependencies.get(variable.name) ?? []) bindVariable(variableFor(name, variable.base), source, copy);
    }

    // Keep every dependency of a URL-valued variable in the same namespace so the
    // browser still evaluates pseudo-element overrides, invalid values and cycles.
    const connections = new Map<string, Set<string>>();
    for (const [name, names] of dependencies) {
      for (const dependency of names) {
        for (const [from, to] of [[name, dependency], [dependency, name]] as const) {
          const adjacent = connections.get(from) ?? new Set<string>();
          adjacent.add(to);
          connections.set(from, adjacent);
        }
      }
    }
    for (const name of urlVariables) {
      for (const adjacent of connections.get(name) ?? []) urlVariables.add(adjacent);
    }
    for (const { variable, copy, value } of values) {
      const properties = frozenProperties.get(copy) ?? new Map<string, FrozenProperty>();
      properties.set(urlVariables.has(variable.name) ? variable.alias : variable.name, { value, base: variable.base });
      frozenProperties.set(copy, properties);
    }
  }

  function pseudoDeclarations(style: CSSStyleDeclaration, base: string, matches: ProgressCopies): Promise<string> {
    const custom = [...style].filter(name => name.startsWith('--')).map(name => ({
      name, value: style.getPropertyValue(name), priority: style.getPropertyPriority(name) ? ' !important' : '',
    }));
    let paint = style.cssText;
    if (custom.length) {
      const regular = document.createElement('span').style;
      regular.cssText = paint;
      for (const { name, value } of custom) {
        regular.removeProperty(name);
        readDependencies(name, value);
      }
      paint = regular.cssText;
    }
    syntax.rewriteVariables(paint, name => {
      const variable = variableFor(name, base);
      for (const [source, copy] of matches) bindVariable(variable, source, copy);
      return name;
    });
    // Emit after all stylesheets have supplied the variables used by their consumers.
    return Promise.resolve().then(async () => {
      const rewritten = replaceVariables(paint, name => urlVariables.has(name) ? variableFor(name, base).alias : name);
      const properties = custom.flatMap(({ name, value, priority }) => {
        if (!urlVariables.has(name)) return [inlineImages(value, base).then(css => `${name}:${css}${priority};`)];
        return [...(variables.get(name)?.values() ?? [])].map(variable => {
          const rewrittenValue = replaceVariables(value, reference => variableFor(reference, variable.base).alias);
          return inlineImages(rewrittenValue, variable.base).then(css => `${variable.alias}:${css}${priority};`);
        });
      });
      const [declarations, ...customProperties] = await Promise.all([inlineImages(rewritten, base), ...properties]);
      return declarations + customProperties.join('');
    });
  }

  function registration(rule: CSSPropertyRule, base: string) {
    const name = rule.name;
    return inlineImages(rule.cssText, base).then(css => {
      if (!urlVariables.has(name)) return css;
      const aliases = [...(variables.get(name)?.values() ?? [])].map(variable =>
        css.replace(/^@property\s+[^\s{]+/, `@property ${variable.alias}`));
      return [css, ...aliases].join('\n');
    });
  }

  function freeze() {
    resolveBindings();
    return [...frozenProperties].map(([copy, properties]) =>
      Promise.all([...properties].map(async ([name, { value, base }]) => {
        copy.style.setProperty(name, await inlineImages(value, base));
      })).then(() => ''));
  }

  return { pseudoDeclarations, registration, freeze };
}
