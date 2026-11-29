import { canonicalCategory, type Category, type Theme } from './screen-tokenize-canonical.mjs';

type Role = 'button' | 'field' | 'badge' | 'tab' | 'tabs' | 'row' | 'card' | 'panel' | 'window' | 'dialog' |
  'composer' | 'menu' | 'icon' | 'avatar' | 'heading' | 'navigation' | 'surface' | 'generic';
interface Context { role: Role; theme?: Theme; subject: string }
export interface VisualProperty {
  category: Category;
  role: string;
  names: readonly string[];
  theme?: Theme;
  unique?: boolean;
}

const roleNames: [Role, RegExp][] = [
  ['badge', /(?:^|[^a-z])(?:badge|chip|hd-screen-status)(?:[^a-z]|$)/u],
  ['avatar', /(?:^|[^a-z])avatar(?:[^a-z]|$)/u],
  ['icon', /(?:^|[^a-z])(?:icon|ico|glyph|spinner)(?:[^a-z]|$)/u],
  ['composer', /(?:^|[^a-z])(?:composer|compose)(?:[^a-z]|$)/u],
  ['field', /(?:^|[^a-z])(?:field|input|textarea|select|textbox|search)(?:[^a-z]|$)/u],
  ['tabs', /(?:^|[^a-z])(?:tabs|segmented|tabbar)(?:[^a-z]|$)/u],
  ['tab', /(?:^|[^a-z])tab(?:[^a-z]|$)/u],
  ['row', /(?:^|[^a-z])row(?:[^a-z]|$)/u],
  ['button', /(?:^|[^a-z])(?:button|btn)(?:[^a-z]|$)/u],
  ['menu', /(?:^|[^a-z])(?:menu|popover|dropdown|tooltip)(?:[^a-z]|$)/u],
  ['dialog', /(?:^|[^a-z])(?:dialog|modal|overlay)(?:[^a-z]|$)/u],
  ['window', /(?:^|[^a-z])(?:window|hd-screen-stage)(?:[^a-z]|$)/u],
  ['card', /(?:^|[^a-z])(?:card|tile|bubble)(?:[^a-z]|$)/u],
  ['panel', /(?:^|[^a-z])panel(?:[^a-z]|$)/u],
  ['navigation', /(?:^|[^a-z])(?:nav|navigation|sidebar)(?:[^a-z]|$)/u],
  ['heading', /(?:^|[^a-z])(?:h[1-6]|heading|title)(?:[^a-z]|$)/u],
  ['surface', /^(?:body|:root|html|\.hd-screen-layout)$/u],
];

const controlRoles = new Set<Role>(['button', 'field', 'badge', 'tab', 'tabs', 'icon', 'avatar']);
const radiusNames: Partial<Record<Role, string[]>> = {
  button: ['radius-control'], field: ['radius-control'], row: ['radius-control'], navigation: ['radius-control'],
  tabs: ['radius-control'], tab: ['radius-tab'], badge: ['radius-detail', 'radius-pill'], avatar: ['radius-pill'],
  card: ['radius-card'], panel: ['radius-panel'], menu: ['radius-card'], dialog: ['radius-overlay'],
  window: ['radius-window'], composer: ['radius-composer'],
};
const surfaceNames: Partial<Record<Role, string[]>> = {
  surface: ['page-bg', 'bg'], navigation: ['bg'], window: ['window'],
  panel: ['surface-panel'], dialog: ['panel'], menu: ['panel'], card: ['card-bg', 'card-in'], row: ['card-bg'],
  field: ['field-bg', 'card-in', 'input'], composer: ['field-bg'], tabs: ['segmented-track-bg'], tab: ['segmented-selected-bg'],
};
const shadowNames = ['shadow-lift', 'shadow-panel-edge', 'shadow-float', 'shadow-tight', 'shadow-overlay', 'shadow-fab',
  'assistant-dialog-shadow', 'hw-launcher-shadow', 'hw-composer-shadow'];
const nameAliases = new Map([['hd-screen-lift', 'shadow-lift'], ['shadow', 'shadow-tight']]);
const controlHeights: Partial<Record<Role, string[]>> = {
  button: ['control-height'], field: ['control-height'], badge: ['status-height'],
};
const gapNames: Partial<Record<Role, string[]>> = { row: ['gap-row'], card: ['gap-card'], window: ['gap-section'] };
const spacingNames = Array.from({ length: 7 }, (_, index) => `space-${index}`);

export function styleTheme(text: string): Theme | undefined {
  const positive = text.toLowerCase().replace(/:not\([^()]*\)/gu, '');
  const themes = [...positive.matchAll(/(?:data-(?:theme|color-scheme)\s*=\s*["']?|prefers-color-scheme\s*:\s*|\.theme[-_]|\btheme[-_])(?<theme>light|dark)(?![\w-])/gu)];
  const first = themes[0]?.groups?.theme;
  if ((first === 'light' || first === 'dark') && themes.every(match => match.groups?.theme === first)) return first;
}

export function styleContext(text: string, theme?: Theme): Context {
  const subject = text.toLowerCase();
  const candidates = subject.split(/,(?![^()]*\))/u).map(selector => {
    const target = selector.trim().split(/\s+(?![^()]*\))|[>+~](?![^()]*\))/u).at(-1) ?? '';
    return roleNames.find(([, pattern]) => pattern.test(target))?.[0] ?? 'generic';
  });
  const role = candidates[0] ?? 'generic';
  return { role: candidates.every(candidate => candidate === role) ? role : 'generic', theme, subject };
}

function customProperty(prop: string, context: Context): VisualProperty | undefined {
  const name = prop.slice(2);
  const canonical = nameAliases.get(name) ?? name.replace(/^hd-screen-/u, '');
  const category = canonicalCategory(canonical);
  if (category) return { category, role: canonical, names: [canonical], theme: context.theme };
  // Imported palettes often define prefixed custom properties with the same role.
  const suffix = canonical.replace(/^(?:rd|w|works|hw|kb|h|ui|se|app|pc|adm|site|mock|dh|wb|wa|da|ha|hd)-/u, '');
  if (suffix !== canonical && suffix !== 'shadow') {
    const family = canonicalCategory(suffix);
    if (family) return { category: family, role: suffix, names: [suffix], theme: context.theme };
  }
  const shadow = /(?:^|-)shadow(?:-|$)/u.test(name);
  const textShadow = /(?:^|-)text-shadow(?:-|$)/u.test(name);
  if (shadow) return {
    category: textShadow ? 'text-shadow' : 'box-shadow', role: name,
    names: textShadow ? [] : shadowNames, theme: context.theme,
  };
}

function colorProperty(prop: string, { role, theme, subject }: Context): VisualProperty {
  const background = prop.startsWith('background');
  const border = prop.startsWith('border') || prop.startsWith('outline');
  let names: string[] = [];
  if (background) {
    if (role === 'button') {
      names = subject.includes('secondary') ? ['button-secondary-bg', 'card-in'] :
        subject.includes('primary') ? ['works-primary-bg', 'primary-bg'] : ['button-secondary-bg', 'primary-bg'];
    } else if (role === 'badge') {
      for (const tone of ['neutral', 'success', 'warning', 'danger']) {
        if (subject.includes(tone)) names = [`status-${tone}-bg`];
      }
    } else names = [...(surfaceNames[role] ?? [])];
  } else if (border) names = prop.startsWith('outline') || subject.includes('focus') ? ['focus-ring'] : ['line', 'input-line'];
  else if (prop === 'color') {
    names = subject.includes('muted') || subject.includes('caption') || subject.includes('hint') ? ['text-muted'] :
      role === 'button' && subject.includes('primary') ? ['works-primary-ink', 'primary-contrast'] :
      ['ink', 'text-muted', 'text-copper', 'text-error'];
  }
  const usage = background ? 'background' : border ? 'line' : prop;
  return { category: 'color', role: `${usage}-${role}`, names, theme };
}

export function visualProperty(prop: string, context: Context): VisualProperty | undefined {
  const { role, theme, subject } = context;
  if (prop.startsWith('--')) return customProperty(prop, context);
  if (prop === 'box-shadow' || prop === 'text-shadow') {
    const names = prop === 'text-shadow' ? [] :
      subject.includes('widget') ? ['hw-overlay-shadow', ...shadowNames] : shadowNames;
    return { category: prop, role, names, theme };
  }
  if (/^(?:-webkit-)?border(?:-[a-z]+){0,2}-radius$/u.test(prop)) {
    return { category: 'radius', role, names: radiusNames[role] ?? [], theme };
  }
  if (/^(?:(?:margin|padding)(?:-[a-z]+){0,2}|(?:row-|column-)?gap)$/u.test(prop)) {
    const usage = prop.endsWith('gap') ? 'gap' : prop.split('-')[0];
    const names = usage === 'gap' ? gapNames[role] ?? [] :
      role === 'window' && (prop === 'padding-inline' || prop === 'padding-left' || prop === 'padding-right') ? ['window-pad-x'] : [];
    return { category: 'spacing', role: `${usage}-${role}`, names: [...names, ...spacingNames], theme };
  }
  if (/^(?:(?:min|max)-)?(?:width|height|inline-size|block-size)$/u.test(prop) && controlRoles.has(role)) {
    const names = /(?:^|-)(?:height|block-size)$/u.test(prop) ? controlHeights[role] ?? [] : [];
    return { category: 'control-size', role: `${role}-${prop}`, names, theme };
  }
  if (prop === 'font-size' || prop === 'font-weight' || prop === 'line-height') {
    return { category: prop, role, names: [], theme, unique: true };
  }
  if (prop === 'font-family') return { category: prop, role, names: ['font-ui', 'font-display'], theme };
  if (prop === 'letter-spacing' || prop === 'word-spacing') return { category: prop, role, names: [], theme };
  if (/^(?:color|background(?:-color|-image)?|border(?:-[a-z]+){0,3}|outline(?:-color)?|fill|stroke|stop-color|caret-color|accent-color|text-decoration(?:-color)?)$/u.test(prop)) {
    return colorProperty(prop, context);
  }
}
