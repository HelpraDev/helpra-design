import { readFile, writeFile, copyFile, cp, mkdir } from "node:fs/promises";

const source = new URL("../site/", import.meta.url);
const output = new URL("../dist/site/", import.meta.url);
const read = (path) => readFile(new URL(path, source), "utf8");
const write = (path, content) => writeFile(new URL(path, output), content);
const sandboxScript = '<script src="./sandbox.js" defer></script>';
const offlinePolicy = [
  "default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:", "font-src 'self' data:", "frame-src 'self'", "connect-src 'none'",
  "object-src 'none'", "base-uri 'none'", "form-action 'none'",
].join("; ");
const policyTag = `<meta http-equiv="Content-Security-Policy" content="${offlinePolicy}">`;
const sandboxStyles = '<link rel="stylesheet" href="./sandbox.css">';
const shell = (title, head, body) => [
  '<!DOCTYPE html>',
  '<html lang="en"><head><meta charset="UTF-8">',
  '<meta name="viewport" content="width=device-width, initial-scale=1">',
  '<link rel="icon" href="./favicon.svg" type="image/svg+xml">',
  '<title>' + title + '</title>',
  policyTag, head,
  '</head><body>' + body + '</body></html>',
].join("\n");

const [landing, landingScript, icons, tokens, font] = await Promise.all([
  read("index.html"), read("app.js"), read("icons.svg"), read("tokens.css"),
  readFile(new URL("fonts/inter-latin-wght-normal.woff2", source)),
]);
const socialMetadata = [...landing.matchAll(/<meta (?:property="og:|name="twitter:)[^>]+>/g)]
  .map(([tag]) => tag).join("\n");

await mkdir(new URL("fonts/", output), { recursive: true });
await Promise.all([
  write("index.html", shell("Helpra Design — Interactive Demo",
    '<meta name="description" content="Explore Helpra Design, the open-source AI-first design editor, in a live canvas with comments and approvals.">' +
    socialMetadata + sandboxStyles + sandboxScript, '<div id="root"></div>')),
  write("preview.html", shell("Helpra Design — Artboard", sandboxStyles + sandboxScript, '<div id="root"></div>')),
  write("landing.html", landing
    .replace("<head>", "<head>" + policyTag)
    .replace(/<label class="helpra-checkbox hd-comment-check">[\s\S]*?<\/label>/, "")
    .replace(/<div class="hd-agent-select" id="hero-agent-select">[\s\S]*?<\/div>/, "")
    .replace("MCP · local", "Local comment")
    .replace("an agent comment popover", "a comment popover")
    .replace("Comment popover with Send to agent option", "Comment popover")
    .replace("O03 · Send Comment to Agent", "O03 · Comment on an artboard")
    .replace('<script type="module" src="./app.js"></script>', sandboxScript + '<script src="./app.js" defer></script>')
    .replace('<body>', '<body>' + icons.replace('<svg ', '<svg style="display:none" aria-hidden="true" '))
    .replaceAll('href="./icons.svg#', 'href="#')),
  cp(new URL("artboard-png/", source), new URL("artboard-png/", output), { recursive: true }),
  write("tokens.css", tokens.replaceAll("./fonts/inter-latin-wght-normal.woff2", "data:font/woff2;base64," + font.toString("base64"))),
  write("app.js", landingScript),
  ...["styles.css", "primitives.css", "shell.css", "preview.css", "artboard.css",
    "features.css", "quickstart.css", "mobile.css", "favicon.svg", "og-image.jpg", "fonts/OFL.txt"].map(path =>
    copyFile(new URL(path, source), new URL(path, output)),
  ),
]);
