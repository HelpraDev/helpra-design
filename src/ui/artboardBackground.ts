import type { Artboard } from "../contracts/project.js";

export function backgroundCss(background: Artboard["background"]): string {
  const surface = "var(--window)";
  if (background?.kind === "solid") return background.color;
  if (background?.kind === "token") return `var(${background.token}, ${surface})`;
  return surface;
}

export function withArtboardColors<T>(theme: Artboard["theme"], useColor: (resolve: (css: string) => string) => T): T {
  const colors = document.createElement("span");
  colors.hidden = true;
  colors.dataset.theme = theme;
  const style = getComputedStyle(document.documentElement);
  // The theme tokens at the root are mirrored by the existing nested design-system selectors.
  const shell = document.createElement("div");
  shell.className = "ds-shell";
  shell.hidden = true;
  shell.append(colors);
  document.body.append(shell);
  try {
    return useColor(css => {
      colors.style.color = css;
      return getComputedStyle(colors).color || style.color;
    });
  } finally {
    shell.remove();
  }
}
