import { screenConstantRef as ref, screenPaletteThemedRef, type ScreenPaletteTheme } from './screen-palette-constants.js';

export const screenPaletteDomainColors = [
  'ink-surface', 'muted', 'line', 'logo-copper', 'text-copper', 'status-accent-bg',
  'selectable-hover-tone', 'disabled-bg', 'disabled-ink', 'primary-bg', 'primary-contrast',
];

export function screenPaletteDomainThemeCss(theme: ScreenPaletteTheme): string {
  const panelStrong = theme === 'dark' ? ref('color.composer-panel-strong.dark') : screenPaletteThemedRef('color', 'panel-strong', theme);
  return [
    `--hd-screen-panel-strong:${panelStrong};`,
    `--hd-screen-switch-off-bg:${ref(`color.switch-off-bg.${theme}`)};`,
    `--hd-screen-panel-edge:${screenPaletteThemedRef('shadow', 'shadow-panel-edge', theme)};`,
    `--hd-screen-bubble-out-bg:${ref(`color.bubble-out-bg.${theme}`)};`,
    `--hd-screen-bubble-out-ink:${ref(`color.bubble-out-ink.${theme}`)};`,
  ].join('');
}

const fullScreenTable = '.hd-screen-document body:has(> .hd-screen-table-scroll:nth-child(1 of :not(script,style)):nth-last-child(1 of :not(script,style)))';

export const screenPaletteDomainCss = `
:root{
  --hd-screen-space-2:${ref('spacing.space-2')};--hd-screen-space-3:${ref('spacing.space-3')};--hd-screen-space-4:${ref('spacing.space-4')};
  --hd-screen-radius-card:${ref('radius.card')};--hd-screen-radius-composer:${ref('radius.composer')};
  --hd-screen-radius-control:${ref('radius.control')};--hd-screen-radius-pill:${ref('radius.pill')};
  --hd-screen-font-size-label:${ref('font-size.label')};--hd-screen-font-size-body:${ref('font-size.body')};
  --hd-screen-font-size-body-large:${ref('font-size.body-large')};
  --hd-screen-font-weight-body:${ref('font-weight.body')};--hd-screen-font-weight-label:${ref('font-weight.label')};
  --hd-screen-line-height-compact:${ref('line-height.compact')};--hd-screen-line-height-relaxed:${ref('line-height.relaxed')};
  --hd-screen-control-height:${ref('size.control-height')};
}
.hd-screen-document body:has(> .hd-screen-sidebar-layout){padding:0}
.hd-screen-sr-only{
  position:absolute;inline-size:1px;block-size:1px;margin:-1px;padding:0;overflow:hidden;
  clip-path:inset(50%);white-space:nowrap;border:0;
}
.hd-screen-sidebar-layout{
  display:grid;grid-template-columns:${ref('size.sidebar-width')} minmax(0,1fr);
  min-block-size:100vh;color:var(--hd-screen-ink);background:var(--hd-screen-page-bg);
}
.hd-screen-sidebar-layout__content{
  display:grid;align-content:start;gap:var(--hd-screen-space-3);min-inline-size:0;
  padding:var(--hd-screen-space-4);background:var(--hd-screen-window);
  border-radius:${ref('radius.window')} 0 0 ${ref('radius.window')};overflow:hidden;box-shadow:var(--hd-screen-panel-edge);
}
.hd-screen-sidebar{
  display:grid;align-content:start;gap:var(--hd-screen-space-4);padding:var(--hd-screen-space-4);
  min-inline-size:0;color:var(--hd-screen-ink);background:var(--hd-screen-page-bg);
}
.hd-screen-sidebar h2,.hd-screen-chat h2{
  margin:0;font-size:var(--hd-screen-font-size-body-large);font-weight:var(--hd-screen-font-weight-label);
  overflow-wrap:anywhere;
}
.hd-screen-sidebar__items{display:grid;gap:${ref('spacing.control-gap')}}
.hd-screen-nav-item{
  display:flex;align-items:center;min-block-size:var(--hd-screen-control-height);min-inline-size:0;gap:${ref('spacing.compact-content')};
  padding:0 var(--hd-screen-space-3);border:0;border-radius:var(--hd-screen-radius-control);
  background:transparent;color:var(--hd-screen-muted);font:inherit;font-size:${ref('font-size.large-control-text')};font-weight:${ref('font-weight.regular')};line-height:${ref('line-height.nav-label')};
  text-align:start;overflow-wrap:anywhere;cursor:pointer;
}
.hd-screen-nav-item__icon{flex:none;display:grid;place-items:center}
.hd-screen-nav-item__icon:empty{display:none}
.hd-screen-nav-item:hover{
  background:color-mix(in srgb,var(--hd-screen-selectable-hover-tone) ${ref('opacity.selectable-hover')},transparent);
}
.hd-screen-nav-item[aria-current="page"]{
  color:var(--hd-screen-ink);background:var(--hd-screen-status-accent-bg);
  box-shadow:var(--hd-screen-lift);font-weight:${ref('font-weight.selection')};
}
.hd-screen-setting{
  display:flex;align-items:center;justify-content:space-between;gap:var(--hd-screen-space-3);
  padding:${ref('spacing.compact-content')} var(--hd-screen-space-3);border-radius:var(--hd-screen-radius-card);background:var(--hd-screen-card-bg);
  color:var(--hd-screen-ink);box-shadow:var(--hd-screen-lift);overflow-wrap:anywhere;
}
.hd-screen-setting strong{
  display:block;font-size:var(--hd-screen-font-size-body);font-weight:var(--hd-screen-font-weight-body);
}
.hd-screen-setting small{
  display:block;margin-block-start:${ref('spacing.micro-inset')};color:var(--hd-screen-text-muted);font-size:var(--hd-screen-font-size-label);font-weight:${ref('font-weight.regular')};
}
.hd-screen-setting__action{display:flex;align-items:center;gap:var(--hd-screen-space-2);flex:none}
.hd-screen-switch{display:inline-flex;cursor:pointer}
.hd-screen-switch input{
  --hd-screen-switch-inset:${ref('spacing.switch-inset')};
  appearance:none;box-sizing:border-box;position:relative;inline-size:${ref('size.switch-width')};block-size:${ref('size.switch-height')};
  margin:0;padding:0;border:none;border-radius:var(--hd-screen-radius-pill);background:var(--hd-screen-switch-off-bg);
  cursor:inherit;transition:background-color ${ref('motion.switch-track')};
}
.hd-screen-switch input::after{
  content:"";position:absolute;inset:var(--hd-screen-switch-inset) auto auto var(--hd-screen-switch-inset);
  inline-size:${ref('size.switch-thumb')};block-size:${ref('size.switch-thumb')};border-radius:var(--hd-screen-radius-pill);
  background:${ref('color.switch-thumb')};box-shadow:var(--hd-screen-lift);transform:translateX(0);transition:transform ${ref('motion.switch-thumb')};
}
.hd-screen-switch input:checked{background:var(--hd-screen-logo-copper)}
.hd-screen-switch input:checked::after{transform:translateX(calc(${ref('size.switch-width')} - ${ref('size.switch-height')}))}
@media(prefers-reduced-motion:reduce){
  .hd-screen-switch input,.hd-screen-switch input::after{transition:none}
}
.hd-screen-chat{
  box-sizing:border-box;display:grid;gap:${ref('spacing.compact-content')};inline-size:100%;min-inline-size:0;
  padding:var(--hd-screen-space-3) ${ref('spacing.content-inset')} var(--hd-screen-space-4);border-radius:var(--hd-screen-radius-card);
  color:var(--hd-screen-ink);background:var(--hd-screen-window);
}
.hd-screen-chat__messages{display:grid;align-content:end;gap:${ref('spacing.content-inset')};min-inline-size:0}
.hd-screen-chat-message{
  max-inline-size:92%;margin:0;font-size:var(--hd-screen-font-size-body-large);line-height:${ref('line-height.chat-message')};overflow-wrap:anywhere;
}
.hd-screen-chat-message--outgoing{
  justify-self:end;padding:${ref('spacing.compact-padding')} ${ref('spacing.chat-bubble-inline')};border-radius:${ref('radius.chat-bubble')};font-weight:${ref('font-weight.medium')};
  color:var(--hd-screen-bubble-out-ink);background:var(--hd-screen-bubble-out-bg);
}
.hd-screen-chat-message--incoming{justify-self:start;display:grid;gap:var(--hd-screen-space-2);font-weight:${ref('font-weight.chat-response')}}
.hd-screen-chat-message--incoming p{margin:0}
.hd-screen-chat-message__meta:empty{display:none}
.hd-screen-chat-source{
  display:inline-flex;align-items:center;gap:${ref('spacing.detail-inset')};color:var(--hd-screen-text-copper);font-size:${ref('font-size.hint')};font-weight:${ref('font-weight.semibold')};
}
.hd-screen-chat-source svg{flex:none}
.hd-screen-composer__shell{
  display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:end;gap:var(--hd-screen-space-2);
  padding:${ref('spacing.detail-inset')} ${ref('spacing.control-gap')};border-radius:var(--hd-screen-radius-composer);
  color:var(--hd-screen-ink-surface);background:var(--hd-screen-panel-strong);box-shadow:var(--hd-screen-lift);
}
.hd-screen-composer__shell textarea{
  box-sizing:border-box;inline-size:100%;min-block-size:var(--hd-screen-control-height);resize:vertical;
  padding:var(--hd-screen-space-2);border:0;border-radius:var(--hd-screen-radius-control);
  background:transparent;color:inherit;font:inherit;font-size:${ref('font-size.large-control-text')};font-weight:${ref('font-weight.regular')};line-height:var(--hd-screen-line-height-relaxed);
}
.hd-screen-composer__shell textarea::placeholder{color:var(--hd-screen-text-muted)}
.hd-screen-composer__shell button{
  display:grid;place-items:center;inline-size:var(--hd-screen-control-height);block-size:var(--hd-screen-control-height);padding:${ref('spacing.space-1')};
  border:0;border-radius:var(--hd-screen-radius-pill);
  color:var(--hd-screen-primary-contrast);background:var(--hd-screen-primary-bg);cursor:pointer;
}
.hd-screen-composer__shell:has(textarea:placeholder-shown) button{
  color:var(--hd-screen-disabled-ink);background:var(--hd-screen-disabled-bg);
}
.hd-screen-table-scroll{
  min-inline-size:0;max-inline-size:100%;overflow:auto;border-radius:var(--hd-screen-radius-card);
  background:var(--hd-screen-card-bg);box-shadow:var(--hd-screen-lift);
}
${fullScreenTable}{padding:0}
${fullScreenTable} > .hd-screen-table-scroll{
  border-radius:0;background:var(--hd-screen-window);box-shadow:none;
}
.hd-screen-table{
  inline-size:100%;border-collapse:separate;border-spacing:0;color:var(--hd-screen-ink);
  font-size:var(--hd-screen-font-size-body);line-height:var(--hd-screen-line-height-compact);
}
.hd-screen-table :is(th,td){padding:0 var(--hd-screen-space-2);white-space:nowrap;text-align:start}
.hd-screen-table thead th{
  box-sizing:border-box;position:sticky;inset-block-start:0;block-size:${ref('size.table-header-height')};
  border-block-end:${ref('size.table-divider-width')} solid var(--hd-screen-line);color:var(--hd-screen-text-muted);background:var(--hd-screen-window);
  font-size:var(--hd-screen-font-size-label);font-weight:var(--hd-screen-font-weight-body);
}
.hd-screen-table tbody tr{block-size:${ref('size.table-row-height')};font-weight:${ref('font-weight.medium')}}
.hd-screen-table tbody th{font-weight:${ref('font-weight.selection')}}
.hd-screen-table tbody tr[aria-current="true"] > :first-child{font-weight:var(--hd-screen-font-weight-label)}
.hd-screen-table .hd-screen-table__number{text-align:end;font-variant-numeric:tabular-nums}
:is(.hd-screen-nav-item,.hd-screen-switch input,.hd-screen-composer__shell button,.hd-screen-table-scroll):focus-visible{
  outline:${ref('size.focus-ring-width')} solid var(--hd-screen-focus-ring);outline-offset:${ref('size.focus-ring-offset')};
}
.hd-screen-composer__shell:has(textarea:focus-visible){
  box-shadow:var(--hd-screen-lift),0 0 0 ${ref('size.focus-ring-width')} var(--hd-screen-field-focus-ring);
}
.hd-screen-composer__shell textarea:focus-visible{outline:none}
@media(forced-colors:active){
  .hd-screen-composer__shell:has(textarea:focus-visible){
    outline:${ref('size.focus-ring-width')} solid Highlight;outline-offset:${ref('size.focus-ring-offset')};
  }
}
@media(max-width:640px){
  .hd-screen-sidebar-layout{grid-template-columns:minmax(0,1fr)}
  .hd-screen-sidebar-layout__content{border-radius:0;box-shadow:none}
}
`;
