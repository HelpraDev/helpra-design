import path from 'node:path';
import type { z } from 'zod';
import { DesignError } from '../contracts/common.js';
import type { dsLifecycleSchemas } from '../contracts/design-system-lifecycle.js';
import { readDesignSystemComponents } from '../project/design-system-components.js';
import { compileSystemFiles, requireValidTokens } from '../project/design-system-seed.js';
import { readDesignSystem, type DesignSystemFiles } from '../project/design-system-transaction.js';
import { resolveModuleMember } from '../project/module-resolution.js';
import type { ProjectWorkspace } from '../project/workspace.js';
import type { Component } from '../contracts/system.js';
import { systemThemes } from '../system/theme-layers.js';
import { ResourceStore } from './resources.js';
import { launchChromium } from './replay.js';

type Request = z.output<typeof dsLifecycleSchemas.design_screenshot_design_system>;
const entry = '\0ds-capture';
const virtualSource = '\0ds-source/';

async function componentBundle(files: DesignSystemFiles, component: Component): Promise<string> {
  const source = component.source.path;
  const paths = new Set(files.paths().filter(file => /^components\/.+\.[cm]?[jt]sx?$/.test(file)));
  const variant = Object.values(component.variants)[0]?.props ?? {};
  const react = component.source.kind === 'react';
  const exportName = component.source.exportName ?? 'default';
  const importer = `import * as preview from ${JSON.stringify(virtualSource + source)};`;
  const start = react ? `
    import { createElement } from "react";
    import { createRoot } from "react-dom/client";
    ${importer}
    for (const sample of document.querySelectorAll(".ds-capture-sample")) {
      createRoot(sample).render(createElement(preview[${JSON.stringify(exportName)}], ${JSON.stringify(variant)}));
    }
  ` : `
    ${importer}
    for (const sample of document.querySelectorAll(".ds-capture-sample")) {
      const tag = globalThis.__dsRegisteredTag;
      if (tag) sample.append(document.createElement(tag));
    }
  `;
  const { build } = await import('vite');
  const result = await build({
    configFile: false, publicDir: false, envDir: false, envPrefix: [], logLevel: 'silent',
    esbuild: false,
    build: { write: false, minify: false, target: 'es2022', rolldownOptions: {
      input: entry, output: { format: 'iife', codeSplitting: false },
    } },
    plugins: [{
      name: 'helpra-design-system-preview',
      resolveId(id, from) {
        if (id === entry || id.startsWith(virtualSource) && paths.has(id.slice(virtualSource.length))) return id;
        if (!from?.startsWith(virtualSource)) return;
        if (['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client'].includes(id)) return;
        const relative = id.startsWith('.') ? path.posix.normalize(path.posix.join(path.posix.dirname(from.slice(virtualSource.length)), id)) : '';
        const member = resolveModuleMember(relative, paths);
        if (!member) throw new DesignError('unresolved_dependency', 'Preview import does not resolve to a design-system component');
        return virtualSource + member;
      },
      async load(id) {
        if (id === entry) return react ? start : start.replace(importer, `import ${JSON.stringify(virtualSource + source)};`);
        if (!id.startsWith(virtualSource)) return;
        const member = id.slice(virtualSource.length);
        const code = await files.text(member);
        if (!code) throw new DesignError('missing_reference', 'Component source is unavailable');
        const ts = await import('typescript');
        return ts.transpileModule(code, { fileName: member, compilerOptions: {
          jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022,
        } }).outputText;
      },
    }],
  });
  const builds = Array.isArray(result) ? result : [result];
  for (const output of builds) if ('output' in output) {
    const chunk = output.output.find(item => item.type === 'chunk' && item.isEntry);
    if (chunk?.type === 'chunk') return chunk.code;
  }
  throw new DesignError('capture_unavailable', 'Component preview could not be compiled');
}

export async function screenshotDesignSystem(workspace: ProjectWorkspace, input: Request) {
  const files = await readDesignSystem(workspace, input.systemId);
  const build = await compileSystemFiles(files, files.system);
  requireValidTokens(build);
  const themes = systemThemes(files.system).filter(theme => input.themeId === undefined || input.themeId === theme.id);
  if (!themes.length) throw new DesignError('missing_reference', 'Unknown screenshot theme');
  const components = [...(await readDesignSystemComponents(files)).values()];
  const component = input.componentId ? components.find(component => component.id === input.componentId) : undefined;
  if (input.componentId && !component) throw new DesignError('missing_reference', 'Unknown screenshot component');
  const script = component ? await componentBundle(files, component) : undefined;
  const css = component && typeof component.extensions?.css === 'string' ? await files.text(component.extensions.css) : undefined;
  const overview = !input.section || input.section === 'overview'
    ? (await files.text('README.md'))?.split(/\r?\n/).filter(line => line.trim()).slice(0, 7) ?? [] : [];
  const browser = await launchChromium().catch(() => { throw new DesignError('capture_unavailable', 'Chromium could not start'); });
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 720 }, reducedMotion: 'reduce', offline: true, serviceWorkers: 'block' });
    await context.route('**/*', route => route.abort());
    await context.routeWebSocket('**/*', socket => socket.close());
    const page = await context.newPage();
    await page.setContent('<!doctype html><html lang="en"><head><meta charset="utf-8"></head><body><main></main></body></html>');
    const styles = themes.map(({ id, colorScheme }) => `[data-theme="${id}"]{color-scheme:${colorScheme};${build.byTheme[id]?.catalog
      .map(token => `${token.cssName}:${token.cssValue};`).join('') ?? ''}}`).join('\n');
    await page.addStyleTag({ content: `
      * {box-sizing:border-box} body{margin:0} main{display:grid;grid-template-columns:repeat(auto-fit,minmax(310px,1fr));gap:2px}
      article{padding:32px;min-height:340px;background:var(--hd-semantic-color-background,Canvas);color:var(--hd-semantic-color-text,CanvasText);font:15px system-ui}
      article h1{font-size:22px} article li{margin-block:8px} .ds-capture-sample{margin-top:24px}
      ${styles}\n${css ?? ''}
    ` });
    await page.evaluate(({ name, cards }) => {
      const main = document.querySelector('main');
      for (const card of cards) {
        const article = document.createElement('article');
        article.dataset.theme = card.id;
        const heading = document.createElement('h1');
        heading.textContent = name;
        const theme = document.createElement('p');
        theme.textContent = card.label;
        const sample = document.createElement('div');
        sample.className = 'ds-capture-sample';
        if (card.values.length > 0) {
          const list = document.createElement('ul');
          for (const value of card.values) {
            const line = document.createElement('li');
            line.textContent = value;
            list.append(line);
          }
          sample.append(list);
        }
        article.append(heading, theme, sample);
        main?.append(article);
      }
    }, { name: component?.name ?? files.system.name, cards: themes.map(({ id, label }) => ({
      id, label, values: component ? [] : input.section === 'components' ? components.map(item => item.name)
        : input.section !== 'tokens' && overview.length ? overview : (build.byTheme[id]?.catalog.filter(token => token.path.startsWith('semantic.')).slice(0, 8) ?? []).map(token => `${token.cssName} · ${token.cssValue}`),
    })) });
    if (script) {
      if (component?.source.kind === 'html') await page.addScriptTag({ content: `
        const define = customElements.define.bind(customElements);
        customElements.define = (name, ...args) => { globalThis.__dsRegisteredTag ??= name; return define(name, ...args); };
      ` });
      await page.addScriptTag({ content: script });
      await page.locator('.ds-capture-sample').first().locator('> *').first().waitFor({ state: 'attached', timeout: 5000 });
    }
    const bytes = await page.screenshot({ type: 'png', fullPage: true, animations: 'disabled', timeout: 10_000 });
    const resource = await new ResourceStore(workspace.stateDir).persist(bytes, 'image/png', `${files.system.id}.png`);
    return { themeIds: themes.map(theme => theme.id), contentRevision: files.revision, resource, mimeType: 'image/png' as const };
  } finally {
    await browser.close();
  }
}
