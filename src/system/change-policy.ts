import { DesignError, type ChangeScope, type Diagnostic, type JsonValue } from '../contracts/common.js';
import type { Component } from '../contracts/system.js';
import { dependentTokenPaths, type CatalogToken } from './tokens.js';
import type { UsageIndex } from './usage-index.js';

export interface SharedRequirement { threadId: string; componentId: string; variant?: string; property: string; value: JsonValue; tokenPath?: string; exception?: { variant: string } | { specializedComponentId: string } }
export interface RequirementConflict { property: string; threadIds: string[]; values: JsonValue[] }
export interface ChangePlan { scope: ChangeScope; groups: { scope: ChangeScope; threadIds: string[] }[]; impactedArtboardIds: string[]; foundUsageIds: string[]; conflicts: RequirementConflict[]; diagnostics: Diagnostic[]; canApply: boolean }

function canonical(value: JsonValue): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key] ?? null)}`).join(',')}}`;
  return JSON.stringify(value);
}

export function structuredRequirementConflicts(requirements: { property: string; value: JsonValue; threadId: string }[]): RequirementConflict[] {
  const properties = new Map<string, typeof requirements>();
  for (const requirement of requirements) properties.set(requirement.property, [...(properties.get(requirement.property) ?? []), requirement]);
  return [...properties.entries()].flatMap(([property, group]) => new Set(group.map(item => canonical(item.value))).size > 1
    ? [{ property, threadIds: [...new Set(group.map(item => item.threadId))], values: [...new Map(group.map(item => [canonical(item.value), item.value])).values()] }] : []);
}

/** Token alias dependants participate in impact; changing a foundation value reaches semantic consumers. */
export function affectedArtboards(index: UsageIndex, scope: ChangeScope, components: Component[] = [], tokens: CatalogToken[] = index.tokenCatalog): { artboardIds: string[]; usageIds: string[] } {
  const componentIds = new Set(scope.componentId ? [scope.componentId] : []);
  let grew = true;
  while (grew) {
    grew = false;
    for (const component of components) if (component.baseComponentIds.some(id => componentIds.has(id)) && !componentIds.has(component.id)) { componentIds.add(component.id); grew = true; }
  }
  const tokenPaths = scope.tokenPath ? dependentTokenPaths(scope.tokenPath, tokens) : new Set<string>();
  const usages = index.usages.filter(usage => {
    switch (scope.kind) {
      case 'project': return true;
      case 'artboard': return usage.artboardId === scope.artboardId;
      case 'component': return Boolean(usage.componentId && componentIds.has(usage.componentId));
      case 'variant': return usage.componentId === scope.componentId && (usage.variant === scope.variant || usage.kind === 'dynamic');
      case 'token': return Boolean(usage.tokenPath && tokenPaths.has(usage.tokenPath));
    }
  });
  return { artboardIds: scope.kind === 'project' ? Object.keys(index.dependencies) : scope.kind === 'artboard' && scope.artboardId ? [scope.artboardId] : [...new Set(usages.map(usage => usage.artboardId))], usageIds: usages.map(usage => usage.id) };
}

export function planSharedChanges(input: { requirements: SharedRequirement[]; components: Component[]; index: UsageIndex; tokenCatalog?: CatalogToken[]; intendedArtboardIds?: string[] }): ChangePlan {
  if (!input.requirements.length) throw new DesignError('invalid_input', 'At least one structured requirement is required');
  const diagnostics: Diagnostic[] = [];
  const groupMap = new Map<string, { scope: ChangeScope; requirements: SharedRequirement[] }>();
  for (const requirement of input.requirements) {
    const component = input.components.find(item => item.id === requirement.componentId);
    if (!component) throw new DesignError('missing_reference', `Unknown component ${requirement.componentId}`);
    let componentId = component.id;
    let variant = requirement.variant;
    if (requirement.exception) {
      if ('variant' in requirement.exception) variant = requirement.exception.variant;
      else {
        const specializedId = requirement.exception.specializedComponentId;
        const specialized = input.components.find(item => item.id === specializedId);
        if (!specialized?.baseComponentIds.includes(component.id)) throw new DesignError('invalid_input', 'Exception must name an existing specialization of the shared component');
        componentId = specialized.id;
      }
    }
    const target = input.components.find(item => item.id === componentId);
    if (variant && !Object.hasOwn(target?.variants ?? {}, variant)) throw new DesignError('missing_reference', `Named variant ${variant} is absent from ${componentId}`);
    const scope: ChangeScope = requirement.tokenPath ? { kind: 'token', tokenPath: requirement.tokenPath } : variant ? { kind: 'variant', componentId, variant } : { kind: 'component', componentId };
    const key = JSON.stringify(scope);
    const current = groupMap.get(key);
    if (current) current.requirements.push(requirement); else groupMap.set(key, { scope, requirements: [requirement] });
  }
  const groups = [...groupMap.values()];
  const conflicts = groups.flatMap(group => structuredRequirementConflicts(group.requirements));
  // A component-wide requirement overlaps every variant of that component.
  for (const broad of groups.filter(group => group.scope.kind === 'component')) for (const narrow of groups.filter(group => group.scope.kind === 'variant' && group.scope.componentId === broad.scope.componentId)) {
    conflicts.push(...structuredRequirementConflicts([...broad.requirements, ...narrow.requirements]));
  }
  const impacts = groups.map(group => affectedArtboards(input.index, group.scope, input.components, input.tokenCatalog ?? input.index.tokenCatalog));
  const impactedArtboardIds = [...new Set(impacts.flatMap(impact => impact.artboardIds))];
  if (groups.some(group => group.scope.kind === 'token') && (!input.intendedArtboardIds || impactedArtboardIds.some(id => !input.intendedArtboardIds?.includes(id)))) diagnostics.push({ code: 'broad_token_impact', message: 'Token scope reaches consumers outside the explicitly intended set; choose a component/variant or declare the whole intended impact', severity: 'error' });
  if (!input.index.coverage.complete) diagnostics.push({ code: 'incomplete_usage_coverage', message: 'Unknown dynamic or detached usages remain; inspect the warnings before claiming completion', severity: 'warning' });
  const first = groups[0];
  if (!first) throw new DesignError('invalid_input', 'No change scope could be selected');
  return { scope: groups.length === 1 ? first.scope : { kind: 'project' }, groups: groups.map(group => ({ scope: group.scope, threadIds: group.requirements.map(item => item.threadId) })), impactedArtboardIds, foundUsageIds: [...new Set(impacts.flatMap(impact => impact.usageIds))], conflicts, diagnostics, canApply: conflicts.length === 0 && !diagnostics.some(item => item.severity === 'error') };
}
