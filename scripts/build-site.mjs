import { copyFile, cp, mkdir, writeFile } from "node:fs/promises";

const source = new URL("../site/", import.meta.url);
const output = new URL("../dist/site/", import.meta.url);
const ui = new URL("../src/ui/", import.meta.url);

const offlinePolicy = [
  "default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:", "font-src 'self' data:", "frame-src 'self'", "connect-src 'none'",
  "object-src 'none'", "base-uri 'none'", "form-action 'none'",
].join("; ");

const socialMetadata = `
  <meta property="og:type" content="website">
  <meta property="og:url" content="https://design.helpra.app/">
  <meta property="og:title" content="Helpra Design — Free &amp; Open-Source AI Design Studio">
  <meta property="og:description" content="Design interfaces together with your AI agent. MCP tools, Open Design System, first-class Orca support. Try the interactive canvas live.">
  <meta property="og:image" content="https://design.helpra.app/og-image.jpg">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:title" content="Helpra Design — Free &amp; Open-Source AI Design Studio">
  <meta name="twitter:description" content="Design interfaces together with your AI agent. MCP tools, Open Design System, first-class Orca support.">
  <meta name="twitter:image" content="https://design.helpra.app/og-image.jpg">
  <link rel="canonical" href="https://design.helpra.app/">
`;

function shell(view, title, metadata = "") {
  return `<!doctype html>
<html lang="en" data-sandbox="${view}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="${offlinePolicy}">
  <title>${title}</title>
  ${metadata}
  <link rel="icon" type="image/svg+xml" href="./favicon.svg">
  <link rel="stylesheet" href="./assets/startup-theme.css">
  <script src="./assets/startup-theme.js"></script>
  <link rel="stylesheet" href="./sandbox.css">
  <script src="./sandbox.js" defer></script>
</head>
<body>
  <div id="root"></div>
</body>
</html>`;
}

const description = '<meta name="description" content="Explore the Helpra Design canvas with live artboards, comments, approvals, and interactive demo settings.">';
const documents = [
  ["index.html", "editor", "Helpra Design — Interactive Demo", description + socialMetadata],
  ["landing.html", "landing", "Helpra Design — A local design workspace", description + socialMetadata],
  ["preview.html", "preview", "Helpra Design — Artboard"],
];

await mkdir(new URL("assets/", output), { recursive: true });
await Promise.all([
  ...documents.map(([file, view, title, metadata]) => writeFile(new URL(file, output), shell(view, title, metadata))),
  ...["startup-theme.css", "startup-theme.js"].map(file =>
    copyFile(new URL(`public/assets/${file}`, ui), new URL(`assets/${file}`, output))),
  copyFile(new URL("assets/helpra-mark.svg", ui), new URL("favicon.svg", output)),
  copyFile(new URL("fonts/OFL.txt", import.meta.resolve("@helpra/ui/tokens.css")), new URL("assets/OFL.txt", output)),
  copyFile(new URL("og-image.jpg", source), new URL("og-image.jpg", output)),
  cp(new URL("artboard-png/", source), new URL("artboard-png/", output), { recursive: true }),
]);
