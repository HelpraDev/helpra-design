import { screenConstantRef as ref } from './screen-palette-constants.js';

const workspace = 'body:has(> .hd-screen-workspace-sidebar + .hd-screen-workspace-area)';
const collapsed = `${workspace}:has(> .hd-screen-workspace-toggle input:checked)`;

function workspaceTheme(theme: 'light' | 'dark'): string {
 return `--hd-workspace-divider:${ref(`color.workspace-divider.${theme}`)};--hd-workspace-nav-active:${ref(`color.workspace-nav-active.${theme}`)}`;
}

const selectorFocusCss = `.hd-screen-workspace-selector summary:focus-visible,
.hd-screen-workspace-selector label:has(input:focus-visible){
  outline:${ref('size.focus-ring-width')} solid var(--hd-screen-focus-ring);outline-offset:${ref('size.focus-ring-offset')};
}`;
const selectorCss = `.hd-screen-workspace-selector{
  padding-inline:${ref('spacing.space-3')};
  font-size:${ref('font-size.control-label')};color:var(--hd-screen-ink);
}
.hd-screen-workspace-selector :is(summary,label){
  display:flex;align-items:center;gap:${ref('spacing.compact-content')};min-block-size:${ref('size.control-height')};
  border-radius:var(--hd-screen-radius-control);cursor:pointer;
}
.hd-screen-workspace-selector summary::-webkit-details-marker{display:none}
.hd-screen-workspace-selector summary svg{flex:none;color:var(--hd-screen-logo-copper)}
.hd-screen-workspace-selector summary::after{content:'⌄';margin-inline-start:auto;color:var(--hd-screen-logo-copper)}
.hd-screen-workspace-selector label{padding-inline:${ref('spacing.space-2')}}
.hd-screen-workspace-selector label:hover{background:var(--hd-screen-button-secondary-bg)}
.hd-screen-workspace-selector input{accent-color:var(--hd-screen-logo-copper)}`;

const nativeSelectorFocusCss = `.hd-screen-workspace-selector select:focus-visible{
  box-shadow:var(--hd-screen-lift),0 0 0 ${ref('size.focus-ring-width')} var(--hd-screen-field-focus-ring);
  outline:${ref('size.focus-ring-width')} solid transparent;outline-offset:${ref('size.focus-ring-offset')};
}
@media(forced-colors:active){
  .hd-screen-workspace-selector select:focus-visible{outline-color:Highlight}
}`;
const nativeSelectorCss = `.hd-screen-workspace-selector{
  display:flex;align-items:center;gap:${ref('spacing.compact-content')};padding-inline:${ref('spacing.space-3')};
  color:var(--hd-screen-logo-copper);
}
.hd-screen-workspace-selector svg{flex:none}
.hd-screen-workspace-selector select{
  inline-size:100%;min-inline-size:0;min-block-size:${ref('size.control-height')};overflow:hidden;text-overflow:ellipsis;
  border:0;border-radius:var(--hd-screen-radius-control);font:inherit;color:var(--hd-screen-ink);
  font-size:${ref('font-size.control-label')};font-weight:${ref('font-weight.body')};background:var(--hd-screen-page-bg);cursor:pointer;
}`;

function workspaceCss(selectorFocus: string, selector: string): string {
 return `
:where(:root,[data-theme="light"]){${workspaceTheme('light')}}
@media(prefers-color-scheme:dark){:root:not([data-theme]){${workspaceTheme('dark')}}}
:where([data-theme="dark"]){${workspaceTheme('dark')}}
${workspace}{
  --hd-workspace-sidebar:clamp(${ref('size.workspace-sidebar-min')},${ref('size.workspace-sidebar-fluid')},${ref('size.sidebar-width')});
  --hd-workspace-toggle-size:${ref('size.table-header-height')};
  display:grid;grid-template-columns:var(--hd-workspace-sidebar) minmax(0,1fr);
  box-sizing:border-box;block-size:100vh;margin:0;padding:0;
}
${collapsed}{grid-template-columns:minmax(0,1fr)}
${collapsed}>.hd-screen-workspace-sidebar{display:none}
${collapsed}>.hd-screen-workspace-area{border-radius:0}
${collapsed} .hd-screen-workspace-header{padding-inline-start:calc(var(--hd-workspace-toggle-size) + ${ref('spacing.space-5')})}
.hd-screen-workspace-sidebar,.hd-screen-workspace-area,
.hd-screen-workspace-sidebar *,.hd-screen-workspace-area *{box-sizing:border-box}
.hd-screen-workspace-sidebar{
  display:flex;flex-direction:column;gap:${ref('spacing.space-3')};min-inline-size:0;min-block-size:0;
  padding:${ref('spacing.space-3')} ${ref('spacing.space-4')} ${ref('spacing.space-4')};
  overflow:auto;background:var(--hd-screen-page-bg);color:var(--hd-screen-ink);
}
.hd-screen-workspace-top{
  display:flex;align-items:center;justify-content:space-between;gap:${ref('spacing.space-2')};min-block-size:${ref('size.control-height')};
}
.hd-screen-workspace-brand{
  display:inline-flex;align-items:center;gap:${ref('spacing.space-2')};
  color:var(--hd-screen-logo-copper);font-family:${ref('font-family.display')};font-size:${ref('font-size.screen-heading')};
  font-weight:${ref('font-weight.regular')};line-height:${ref('line-height.compact')};
}
.hd-screen-workspace-brand svg{display:block;inline-size:${ref('size.workspace-brand-width')};block-size:${ref('size.workspace-brand-height')};flex:none}
.hd-screen-workspace-toggle{
  position:fixed;inset-block-start:${ref('spacing.content-inset')};
  inset-inline-start:calc(var(--hd-workspace-sidebar) - var(--hd-workspace-toggle-size) - ${ref('spacing.space-4')});
  display:grid;place-items:center;inline-size:var(--hd-workspace-toggle-size);block-size:var(--hd-workspace-toggle-size);
  border-radius:var(--hd-screen-radius-control);cursor:pointer;color:var(--hd-screen-ink);box-sizing:border-box;
}
${collapsed}>.hd-screen-workspace-toggle{inset-block-start:${ref('spacing.space-2')};inset-inline-start:${ref('spacing.space-3')}}
.hd-screen-workspace-toggle input{position:absolute;inset:0;inline-size:100%;block-size:100%;margin:0;opacity:0;cursor:inherit}
.hd-screen-workspace-toggle:hover,.hd-screen-workspace-toggle:has(input:checked){background:var(--hd-screen-button-secondary-bg)}
.hd-screen-workspace-toggle:has(input:focus-visible),
.hd-screen-workspace-sidebar .hd-screen-nav-item:focus-visible{
  outline:${ref('size.focus-ring-width')} solid var(--hd-screen-focus-ring);outline-offset:${ref('size.focus-ring-offset')};
}
${selectorFocus}
.hd-screen-workspace-spaces{
  padding-block-end:${ref('spacing.space-3')};border-block-end:${ref('size.table-divider-width')} solid var(--hd-workspace-divider);
}
${selector}
.hd-screen-workspace-sidebar .hd-screen-nav-item[aria-current="page"]{background:var(--hd-workspace-nav-active)}
.hd-screen-workspace-sidebar .hd-screen-nav-item[aria-current="page"] .hd-screen-nav-item__icon{color:var(--hd-screen-logo-copper)}
.hd-screen-workspace-footer{
  margin-block-start:auto;padding-block-start:${ref('spacing.space-3')};
  border-block-start:${ref('size.table-divider-width')} solid var(--hd-workspace-divider);
}
.hd-screen-workspace-profile{display:flex;align-items:center;gap:${ref('spacing.space-2')};min-inline-size:0}
.hd-screen-workspace-profile>span{
  display:grid;flex:none;place-items:center;inline-size:${ref('size.workspace-avatar')};block-size:${ref('size.workspace-avatar')};
  border-radius:var(--hd-screen-radius-pill);
  background:var(--hd-screen-status-accent-bg);color:var(--hd-screen-ink);
  font-size:var(--hd-screen-font-size-label);font-weight:${ref('font-weight.body')};
}
.hd-screen-workspace-profile>div{min-inline-size:0;line-height:${ref('line-height.control-text')}}
.hd-screen-workspace-profile :is(strong,small){display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.hd-screen-workspace-profile small{color:var(--hd-screen-muted)}
.hd-screen-workspace-area{
  display:flex;flex-direction:column;min-inline-size:0;min-block-size:0;overflow:hidden;
  background:var(--hd-screen-window);color:var(--hd-screen-ink);
  border-radius:${ref('radius.window')} 0 0 ${ref('radius.window')};box-shadow:var(--hd-screen-panel-edge);
}
.hd-screen-workspace-header{
  display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:${ref('spacing.space-2')};
  min-block-size:${ref('size.works-window-header-height')};padding:${ref('spacing.space-1')} ${ref('spacing.space-5')};
  border-block-end:${ref('size.table-divider-width')} solid var(--hd-workspace-divider);
}
.hd-screen-workspace-header>div{display:flex;align-items:center;gap:${ref('spacing.space-2')};min-inline-size:0}
.hd-screen-workspace-header svg{flex:none;color:var(--hd-screen-logo-copper)}
.hd-screen-workspace-header h1{
  margin:0;font-size:var(--hd-screen-font-size-body-large);font-weight:${ref('font-weight.body')};
  line-height:${ref('line-height.control-text')};overflow-wrap:anywhere;
}
.hd-screen-workspace-actions{flex-wrap:wrap}
.hd-screen-workspace-actions:empty{display:none}
.hd-screen-workspace-actions .hd-screen-button{min-block-size:${ref('size.workspace-header-action-height')};box-shadow:none}
.hd-screen-workspace-content{flex:auto;display:grid;align-items:start;min-inline-size:0;min-block-size:0;overflow:auto}
.hd-screen-workspace-content:has(> .hd-screen-workspace-home){align-items:stretch}
.hd-screen-workspace-content> :not(.hd-screen-workspace-home){margin:${ref('spacing.space-4')}}
.hd-screen-workspace-home{
  display:grid;grid-template-columns:minmax(0,1fr) minmax(${ref('size.workspace-tasks-min')},${ref('size.workspace-tasks-fluid')});
  gap:${ref('spacing.space-4')};
  min-inline-size:0;padding:${ref('spacing.space-5')} ${ref('spacing.space-4')} ${ref('spacing.space-5')};
}
.hd-screen-workspace-home>section{
  display:grid;grid-template-rows:auto 1fr auto;gap:${ref('spacing.space-5')};
  inline-size:min(100%,${ref('size.workspace-home-width')});min-inline-size:0;justify-self:center;
}
.hd-screen-workspace-home>section>.hd-screen-workspace-brand{
  display:grid;place-items:center;justify-self:center;
  inline-size:${ref('size.workspace-home-mark')};block-size:${ref('size.workspace-home-mark')};
  border-radius:var(--hd-screen-radius-pill);background:var(--hd-screen-panel-strong);box-shadow:var(--hd-screen-lift);
}
.hd-screen-workspace-home>section>.hd-screen-workspace-brand svg{
  inline-size:${ref('size.workspace-home-mark-width')};block-size:${ref('size.table-header-height')};
}
.hd-screen-workspace-home>section>.hd-screen-workspace-brand span{display:none}
.hd-screen-workspace-home>section>.hd-screen-text{align-self:end;color:var(--hd-screen-ink)}
.hd-screen-workspace-home>aside .hd-screen-card{background:var(--hd-screen-panel-strong)}
.hd-screen-workspace-home>aside .hd-screen-list-row{
  display:grid;gap:${ref('spacing.space-1')};background:transparent;box-shadow:none;padding:0;
}
@media(max-width:960px){
  .hd-screen-workspace-home{grid-template-columns:minmax(0,1fr);align-content:start}
}
@media(max-width:600px){
  ${workspace}{grid-template-columns:minmax(0,1fr);grid-template-rows:auto minmax(0,1fr)}
  ${collapsed}{grid-template-rows:minmax(0,1fr)}
  .hd-screen-workspace-toggle{inset-block-start:${ref('spacing.compact-padding')};inset-inline: auto ${ref('spacing.space-4')}}
  ${collapsed}>.hd-screen-workspace-toggle{inset-inline-end:auto}
  .hd-screen-workspace-sidebar{gap:${ref('spacing.space-2')};padding-block:${ref('spacing.space-2')}}
  .hd-screen-workspace-sidebar .hd-screen-sidebar__items{
    display:flex;overflow:auto;padding:${ref('spacing.space-1')};scroll-padding-inline:${ref('spacing.space-1')};
  }
  .hd-screen-workspace-sidebar .hd-screen-nav-item{flex:none}
  .hd-screen-workspace-spaces,.hd-screen-workspace-footer{display:none}
  .hd-screen-workspace-area{border-radius:${ref('radius.window')} ${ref('radius.window')} 0 0}
}
`;
}

export const workspaceScreenCss = workspaceCss(selectorFocusCss, selectorCss);
export const nativeWorkspaceScreenCss = workspaceCss(nativeSelectorFocusCss, nativeSelectorCss);
