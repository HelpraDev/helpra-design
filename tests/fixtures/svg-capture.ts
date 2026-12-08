export const iconThemes = {
  dark: { ink: [232, 227, 221], surface: [38, 35, 33] },
  light: { ink: [51, 46, 42], surface: [244, 240, 235] },
};

export const iconStyle = `<style>
  :root { color-scheme: light; --icon-ink: rgb(51 46 42); --icon-surface: rgb(244 240 235) }
  :root[data-theme="dark"] { color-scheme: dark; --icon-ink: rgb(232 227 221); --icon-surface: rgb(38 35 33) }
  .fixture-sprite { position: absolute; width: 0; height: 0; color: black; pointer-events: none }
  .fixture-button { position: absolute; top: 24px; left: 40px; width: 48px; height: 40px; box-sizing: border-box;
    display: grid; place-items: center; padding: 0; border: 0; background: var(--icon-surface); color: var(--icon-ink) }
  .fixture-icon { display: block; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round }
  #fixture-focus .fixture-dot { fill: black }
  #fixture-focus[data-theme="dark"] .fixture-dot { fill: currentColor }
  :root[data-theme] #fixture-focus path { stroke: black }
</style>`;

export const iconMarkup = `
  <svg class="fixture-sprite" width="0" height="0" aria-hidden="true">
    <symbol id="fixture-focus" data-theme="dark" viewBox="0 0 24 24">
      <circle class="fixture-dot" cx="12" cy="12" r="3" fill="currentColor" stroke="none"/>
      <path d="M7 3H3V7 M17 3H21V7 M3 17V21H7 M21 17V21H17"/>
    </symbol>
  </svg>
  <button class="fixture-button" data-design-id="fixture-expand" aria-label="Expand design">
    <svg class="fixture-icon" width="24" height="24" aria-hidden="true"><use href="#fixture-focus"/></svg>
  </button>`;
