import { afterEach, expect, test, vi } from 'vitest';
import { changeEditorScreen, disposeEditorRouteMotion, editorScreen } from '../../src/ui/editorRouteMotion.js';

afterEach(() => {
  disposeEditorRouteMotion();
  vi.unstubAllGlobals();
});

function environment(matches = false) {
  const attributes = new Set<string>();
  const open = vi.fn((commit: () => void) => {
    commit();
    return { ready: Promise.resolve(), finished: Promise.resolve(), skipTransition: vi.fn() };
  });
  vi.stubGlobal('document', {
    querySelector: () => ({ dataset: { editorScreen: 'canvas' }, querySelectorAll: () => [] }),
    documentElement: { setAttribute: (name: string) => attributes.add(name), removeAttribute: (name: string) => attributes.delete(name) },
    startViewTransition: open,
  });
  vi.stubGlobal('matchMedia', () => ({ matches }));
  vi.stubGlobal('MutationObserver', class { observe() {} disconnect() {} });
  return { attributes, open };
}

test('changes screen inside the browser transition and releases its animation attribute', async () => {
  const { attributes, open } = environment();
  const commit = vi.fn();
  changeEditorScreen(editorScreen(new URLSearchParams('systemId=helpra')), commit);
  expect(open).toHaveBeenCalledOnce();
  expect(commit).toHaveBeenCalledOnce();
  expect(attributes.has('data-editor-transition')).toBe(true);
  await Promise.resolve();
  expect(attributes.has('data-editor-transition')).toBe(false);
});

test.each([true, false])('commits immediately for reduced motion or a same-screen visit (reduce %s)', reduce => {
  const { attributes, open } = environment(reduce);
  const commit = vi.fn();
  const query = reduce ? '' : 'workingCopyId=test&pageId=another';
  changeEditorScreen(editorScreen(new URLSearchParams(query)), commit);
  expect(commit).toHaveBeenCalledOnce();
  expect(open).not.toHaveBeenCalled();
  expect(attributes.size).toBe(0);
});

test('distinguishes the sandbox’s default canvas from its explicit Home route', () => {
  expect(editorScreen(new URLSearchParams(), 'canvas')).toBe('canvas');
  expect(editorScreen(new URLSearchParams('view=home'), 'canvas')).toBe('home');
});

test.each(['error', 'unmount', 'route change', 'same-screen navigation'] as const)('releases the focus observer after %s', async ending => {
  const body = {};
  const document = { activeElement: body, documentElement: {} };
  function target(phase: string) {
    const element = {
      dataset: { editorRouteFocus: phase },
      closest: () => null,
      getClientRects: () => [{ width: 80 }],
      focus: vi.fn(() => { document.activeElement = element; }),
    };
    return element;
  }
  const loading = target('loading');
  const errorAction = target('');
  let visible = loading;
  let screen = 'home';
  const route = { dataset: { get editorScreen() { return screen; } }, querySelectorAll: () => [visible],
    contains: (element: unknown) => element === visible };
  vi.stubGlobal('document', { ...document, get activeElement() { return document.activeElement; },
    querySelector: (selector: string) => selector.includes(`data-editor-screen="${screen}"`) || !selector.includes('="') ? route : null });
  let mutate = () => {};
  const disconnect = vi.fn();
  vi.stubGlobal('MutationObserver', class {
    constructor(callback: () => void) { mutate = callback; }
    observe() {}
    disconnect = disconnect;
  });
  changeEditorScreen('canvas', () => { screen = 'canvas'; }, false);
  await Promise.resolve();
  expect(loading.focus).toHaveBeenCalledOnce();
  if (ending === 'error') {
    visible = errorAction;
    document.activeElement = body;
    mutate();
    expect(errorAction.focus).toHaveBeenCalledOnce();
  } else if (ending === 'unmount') {
    disposeEditorRouteMotion();
  } else if (ending === 'same-screen navigation') {
    changeEditorScreen('canvas', () => {});
  } else {
    changeEditorScreen(undefined, () => { screen = 'settings'; });
  }
  expect(disconnect).toHaveBeenCalledOnce();
});

test('moves focus off body during a project-unavailable redirect and stops when Home is ready', async () => {
  const body = {};
  let active: unknown = body;
  function target(phase: string) {
    const element = {
      dataset: { editorRouteFocus: phase },
      closest: () => null,
      getClientRects: () => [{ width: 80 }],
      focus: () => { active = element; },
    };
    return element;
  }
  const fallback = target('loading');
  const heading = target('');
  let visible: typeof fallback | undefined;
  const home = { querySelectorAll: () => [visible], contains: (element: unknown) => element === visible };
  vi.stubGlobal('document', {
    get activeElement() { return active; },
    documentElement: {},
    querySelector: () => visible ? home : null,
  });
  let mutate = () => {};
  const disconnect = vi.fn();
  vi.stubGlobal('MutationObserver', class {
    constructor(callback: () => void) { mutate = callback; }
    observe() {}
    disconnect = disconnect;
  });

  changeEditorScreen('home', () => {}, false);
  await Promise.resolve();
  expect(active).toBe(body);
  visible = fallback;
  mutate();
  expect(active).toBe(fallback);
  expect(disconnect).not.toHaveBeenCalled();
  visible = heading;
  mutate();
  expect(active).toBe(heading);
  expect(disconnect).toHaveBeenCalledOnce();
});
