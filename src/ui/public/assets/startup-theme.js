// Set the theme before the stylesheet paints, while the editor bundles load.
const root = document.documentElement;
let theme = root.hasAttribute("data-external") && matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
try {
  const saved = localStorage.getItem("helpra-design-ui-theme");
  if (saved === "light" || saved === "dark") theme = saved;
} catch {
  // Restricted storage keeps the default theme.
}
if (root.dataset.sandbox === "landing" || root.dataset.sandbox === "preview") {
  const preview = new URLSearchParams(location.search);
  const requested = preview.get("theme");
  if (requested === "light" || requested === "dark") theme = requested;
}
root.dataset.theme = theme;
