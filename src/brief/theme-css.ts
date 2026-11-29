import postcss, { type ChildNode } from 'postcss';
import type { ProjectReadBudget } from '../contracts/project-read.types.js';

export type ThemeValues = Record<string, string | null>;
type Declaration = { value: string; important: boolean; specificity: number };

// Only selectors that directly establish a theme belong in the project-wide digest.
// A descendant selector could scope the same variable to a single widget.
function themeSelector(selector: string) {
 const match = /^(html)?(:root)?(?:\.([\w-]+)|\[data-theme\s*=\s*(?:"([\w-]+)"|'([\w-]+)'|([\w-]+))\s*\])?$/u.exec(selector);
 if (!match || !selector) return;
 const theme = (match[3] ?? match[4] ?? match[5] ?? match[6]);
 const specificity = Number(Boolean(match[1])) + 10 * (Number(Boolean(match[2])) + Number(Boolean(theme)));
 return { theme, specificity };
}

function priority(a: Declaration, b: Declaration) {
 // Rules and declarations are visited in source order, so the incoming declaration wins ties.
 return Number(a.important) - Number(b.important) || a.specificity - b.specificity;
}

export function stylesheetValues(source: string, budget: ProjectReadBudget, themes: { id: string; colorScheme: string }[] = [
 { id: 'light', colorScheme: 'light' }, { id: 'dark', colorScheme: 'dark' },
]) {
 const cascade = new Map(themes.map(theme => [theme.id, new Map<string, Declaration>()]));
 function visit(nodes: ChildNode[], media: string | undefined, depth: number) {
  for (const rule of nodes) {
   budget.nodes(1, depth);
   if (rule.type === 'atrule' && rule.name.toLowerCase() === 'media' && rule.nodes) {
    const query = /^(?:(?:only\s+)?(?:screen|all)\s+and\s+)?\(\s*prefers-color-scheme\s*:\s*(dark|light)\s*\)$/iu.exec(rule.params);
    const theme = query?.[1]?.toLowerCase();
    if (theme && (!media || theme === media)) visit(rule.nodes, theme, depth + 1);
   }
   if (rule.type !== 'rule') continue;
   const selectors = rule.selectors.map(themeSelector).filter(s => s !== undefined);
   for (const { id, colorScheme } of themes) {
    if (media && media !== colorScheme) continue;
    const matching = selectors.filter(s => !s.theme || s.theme === id);
    if (!matching.length) continue;
    const best = matching.reduce((a, b) => b.specificity > a.specificity ? b : a);
    for (const decl of rule.nodes) {
     budget.nodes();
     if (decl.type !== 'decl' || !/^--[\w-]+$/u.test(decl.prop)) continue;
     const next = { value: decl.value.trim(), important: Boolean(decl.important), specificity: best.specificity };
     const previous = cascade.get(id)?.get(decl.prop);
     if (!previous || priority(next, previous) >= 0) cascade.get(id)?.set(decl.prop, next);
    }
   }
  }
 }
 visit(postcss.parse(source, { from: undefined, map: false }).nodes, undefined, 0);
 const values = new Map<string, ThemeValues>();
 for (const name of new Set([...cascade.values()].flatMap(decls => [...decls.keys()]))) {
  values.set(name, Object.fromEntries([...cascade].map(([id, decls]) => [id, decls.get(name)?.value ?? null])));
 }
 return values;
}
