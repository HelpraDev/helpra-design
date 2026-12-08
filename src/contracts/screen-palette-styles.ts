import { resolveScreenConstants } from './screen-constants.js';
import { defaultScreenConstants, screenConstantRef as ref, screenPaletteThemedRef, type ScreenPaletteTheme } from './screen-palette-constants.js';
import { screenPaletteDomainColors, screenPaletteDomainCss, screenPaletteDomainThemeCss } from './screen-palette-domain.styles.js';
import { workspaceScreenCss } from './screen-workspace-styles.js';

const colors = [
  'page-bg', 'window', 'card-bg', 'card-in', 'field-bg', 'ink', 'text-muted',
  'button-secondary-bg', 'works-primary-bg', 'works-primary-ink', 'focus-ring', 'field-focus-ring',
  'button-hover-overlay', 'button-active-overlay', 'status-neutral-bg', 'status-success-bg',
  'status-warning-bg', 'status-danger-bg',
  ...screenPaletteDomainColors,
];
function paletteVariables(theme: ScreenPaletteTheme): string {
  return [
    ...colors.map(name => `--hd-screen-${name}:${screenPaletteThemedRef('color', name, theme)};`),
    `--hd-screen-lift:${screenPaletteThemedRef('shadow', 'shadow-lift', theme)};`,
    screenPaletteDomainThemeCss(theme),
  ].join('');
}

export const baseScreenPaletteCssTemplate = `
:where(:root,[data-theme="light"]){${paletteVariables('light')}}
@media(prefers-color-scheme:dark){:root:not([data-theme]){${paletteVariables('dark')}}}
:where([data-theme="dark"]){${paletteVariables('dark')}}
.hd-screen-document body,.hd-screen-layout{
  background:var(--hd-screen-page-bg);color:var(--hd-screen-ink);
  font:${ref('font-weight.medium')} ${ref('font-size.body-large')}/${ref('line-height.relaxed')} ${ref('font-family.screen-ui')};
}
.hd-screen-document body{margin:0;min-block-size:100vh}
.hd-screen-document body:not(:has(> .hd-screen-layout)){padding:clamp(${ref('spacing.space-3')},3vw,${ref('spacing.space-6')})}
.hd-screen-layout,.hd-screen-layout *,.hd-screen-layout *::before,.hd-screen-layout *::after{box-sizing:border-box}
.hd-screen-layout{min-block-size:100vh;padding:clamp(${ref('spacing.space-3')},3vw,${ref('spacing.space-6')});display:grid;align-items:start}
.hd-screen-stage{
  min-block-size:100%;min-inline-size:0;display:grid;align-content:start;gap:${ref('spacing.space-5')};
  padding:clamp(${ref('spacing.space-4')},3.6vw,${ref('spacing.window-pad-x')});border-radius:${ref('radius.window')};background:var(--hd-screen-window);
}
.hd-screen-columns{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:${ref('spacing.gap-card')}}
.hd-screen-columns>div{display:grid;align-content:start;gap:${ref('spacing.gap-card')}}
.hd-screen-heading,.hd-screen-subheading,.hd-screen-text{margin:0;overflow-wrap:anywhere}
.hd-screen-heading{font-size:${ref('font-size.screen-heading')};font-weight:${ref('font-weight.body')};line-height:${ref('line-height.section-title')};color:var(--hd-screen-ink)}
.hd-screen-subheading{font-size:${ref('font-size.body-large')};font-weight:${ref('font-weight.body')};line-height:${ref('line-height.control-text')};color:var(--hd-screen-ink)}
.hd-screen-text{color:var(--hd-screen-text-muted)}
.hd-screen-card,.hd-screen-panel{
  display:grid;gap:${ref('spacing.gap-card')};padding:${ref('spacing.space-4')};border:0;border-radius:${ref('radius.card')};
  color:var(--hd-screen-ink);background:var(--hd-screen-card-bg);box-shadow:var(--hd-screen-lift);
}
.hd-screen-panel{background:var(--hd-screen-window)}
.hd-screen-card .hd-screen-card{background:var(--hd-screen-card-in);box-shadow:none}
.hd-screen-list{display:grid;gap:${ref('spacing.gap-row')};padding:0;margin:0;list-style:none}
.hd-screen-list-row{
  display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:${ref('spacing.gap-row')} ${ref('spacing.space-4')};
  padding:${ref('spacing.space-3')} ${ref('spacing.content-inset')};border-radius:${ref('radius.block')};background:var(--hd-screen-card-bg);
  color:var(--hd-screen-ink);box-shadow:var(--hd-screen-lift);
}
.hd-screen-list-row__title{font-size:${ref('font-size.row-title')};font-weight:${ref('font-weight.body')};overflow-wrap:anywhere}
.hd-screen-list-row__aside,.hd-screen-actions{display:flex;gap:${ref('spacing.gap-row')};flex-wrap:wrap;align-items:center}
.hd-screen-field{display:grid;gap:${ref('spacing.control-gap')};font-size:${ref('font-size.label')};font-weight:${ref('font-weight.body')};color:var(--hd-screen-ink)}
.hd-screen-field :is(input,textarea){
  box-sizing:border-box;min-width:0;width:100%;min-height:${ref('size.control-height')};
  padding:${ref('spacing.compact-padding')} ${ref('spacing.space-3')};border:0;border-radius:${ref('radius.control')};
  color:inherit;background:var(--hd-screen-field-bg);font-family:inherit;
  font-size:${ref('font-size.body-large')};font-weight:${ref('font-weight.medium')};line-height:${ref('line-height.control-text')};
}
.hd-screen-field textarea{resize:vertical}
.hd-screen-card :is(.hd-screen-field input,.hd-screen-field textarea,.hd-screen-button--secondary),
.hd-screen-list-row .hd-screen-button--secondary{background:var(--hd-screen-card-in)}
.hd-screen-status{
  display:inline-flex;align-items:center;justify-self:start;min-height:${ref('size.status-height')};
  padding:0 ${ref('spacing.space-2')};border-radius:${ref('radius.control-xs')};color:var(--hd-screen-ink);
  font-size:${ref('font-size.label')};font-weight:${ref('font-weight.body')};white-space:nowrap;
}
.hd-screen-status--neutral{background:var(--hd-screen-status-neutral-bg)}
.hd-screen-status--success{background:var(--hd-screen-status-success-bg)}
.hd-screen-status--warning{background:var(--hd-screen-status-warning-bg)}
.hd-screen-status--danger{background:var(--hd-screen-status-danger-bg)}
.hd-screen-button{
  display:inline-flex;align-items:center;justify-content:center;justify-self:start;min-height:${ref('size.control-height')};
  padding:0 ${ref('spacing.content-inset')};border:0;border-radius:${ref('radius.control')};box-shadow:var(--hd-screen-lift);
  font-family:inherit;font-size:${ref('font-size.control-label')};font-weight:${ref('font-weight.body')};line-height:${ref('line-height.compact')};cursor:pointer;
}
.hd-screen-button--primary{background:var(--hd-screen-works-primary-bg);color:var(--hd-screen-works-primary-ink)}
.hd-screen-button--secondary{background:var(--hd-screen-button-secondary-bg);color:var(--hd-screen-ink)}
.hd-screen-button:hover{background-image:linear-gradient(var(--hd-screen-button-hover-overlay),var(--hd-screen-button-hover-overlay))}
.hd-screen-button:active{background-image:linear-gradient(var(--hd-screen-button-active-overlay),var(--hd-screen-button-active-overlay))}
.hd-screen-button:focus-visible{
  outline:${ref('size.focus-ring-width')} solid var(--hd-screen-focus-ring);outline-offset:${ref('size.focus-ring-offset')};
}
.hd-screen-field :is(input,textarea):focus-visible{
  box-shadow:inset 0 0 0 ${ref('size.focus-ring-width')} var(--hd-screen-field-focus-ring);
  outline:${ref('size.focus-ring-width')} solid transparent;outline-offset:calc(0px - ${ref('size.focus-ring-width')});
}
@media(forced-colors:active){
  .hd-screen-field :is(input,textarea):focus-visible{outline-color:Highlight}
}
@media(max-width:600px){
  .hd-screen-columns{grid-template-columns:minmax(0,1fr)}
  .hd-screen-button{min-height:${ref('size.touch-control-height')}}
}
${screenPaletteDomainCss}
`;

export const screenPaletteCssTemplate = baseScreenPaletteCssTemplate + workspaceScreenCss;
export const screenPaletteCss = resolveScreenConstants(screenPaletteCssTemplate, defaultScreenConstants);
