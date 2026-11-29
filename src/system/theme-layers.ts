import type { System } from '../contracts/system.js';

export function systemThemeIds(system: System): string[] {
  return system.themes?.map(theme => theme.id) ?? Object.keys(system.tokens).filter(id => id !== 'foundation');
}

export function systemThemes(system: System): NonNullable<System['themes']> {
  return system.themes ?? systemThemeIds(system).map((id, index) => ({
    id, label: id, colorScheme: id === 'dark' ? 'dark' : 'light', isDefault: index === 0,
  }));
}

export function defaultSystemTheme(system?: System): string {
  if (!system) return 'light';
  const themes = systemThemes(system);
  return themes.find(theme => theme.isDefault)?.id ?? themes[0]?.id ?? 'light';
}
