import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import { oauthPaths } from '../../../contracts/external-credentials.js';
import { helpraFocus } from '../../../contracts/helpra-focus.js';

type Language = 'en' | 'ru';
type Outcome = 'success' | 'cancelled' | 'invalid' | 'error';
const copy = {
  en: {
    success: 'You’re signed in to Helpra Design',
    cancelled: 'Sign-in was cancelled',
    invalid: 'This sign-in request is invalid',
    error: 'Couldn’t complete sign-in',
    server: 'Server',
    returnTerminal: 'You can close this tab and return to your terminal.',
    retry: 'Return to your terminal to start sign-in again.',
    close: 'Close tab',
    manualClose: 'Close this tab using your browser, then return to your terminal.',
  },
  ru: {
    success: 'Вы вошли в Helpra Design',
    cancelled: 'Вход отменён',
    invalid: 'Недействительный запрос на вход',
    error: 'Не удалось завершить вход',
    server: 'Сервер',
    returnTerminal: 'Эту вкладку можно закрыть и вернуться в терминал.',
    retry: 'Вернитесь в терминал, чтобы начать вход заново.',
    close: 'Закрыть вкладку',
    manualClose: 'Закройте вкладку в браузере и вернитесь в терминал.',
  },
} as const;

const markAssetUrl = import.meta.url.endsWith('.ts')
  ? new URL('../../../ui/assets/helpra-mark.svg', import.meta.url)
  : new URL('../../assets/helpra-mark.svg', import.meta.url);
const mark = 'data:image/svg+xml;base64,' + readFileSync(markAssetUrl).toString('base64');
const styles = `
  :root {
    color-scheme: light;
    --page: #f5f2ec;
    --card: #faf8f4;
    --ink: #282520;
    --muted: #655e55;
    --accent: #b05c34;
    --focus-ring: ${helpraFocus.light.control};
    --danger: #b14639;
    --detail: #f2ede5;
    --control: #efe9df;
    --hover: #e9dfd2;
    --lift: 0 .5px .5px #37322c1a, 0 1px 1.5px -1px #37322c1f;
    font: 400 16px/1.5 Inter, system-ui, sans-serif;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      color-scheme: dark;
      --page: #191919;
      --card: #252525;
      --ink: #f2ede6;
      --muted: #c1b8ae;
      --accent: #c97b54;
      --focus-ring: ${helpraFocus.dark.control};
      --danger: #ee735f;
      --detail: #2d2b29;
      --control: #332e2b;
      --hover: #413833;
      --lift: 0 .25px .5px #0004, 0 .5px 1px #0002;
    }
  }
  * { box-sizing: border-box; }
  body {
    display: grid;
    place-items: center;
    min-height: 100vh;
    min-height: 100dvh;
    margin: 0;
    padding: 20px;
    background: var(--page);
    color: var(--ink);
  }
  main { width: min(100%, 464px); }
  .brand {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 9px;
    margin-bottom: 20px;
    font-size: .9375rem;
    font-weight: 600;
  }
  .card {
    padding: clamp(20px, 8vw, 36px);
    border-radius: 13px;
    background: var(--card);
    box-shadow: var(--lift);
    text-align: center;
  }
  .icon {
    display: grid;
    place-items: center;
    width: 54px;
    height: 54px;
    margin: 0 auto 16px;
    border-radius: 50%;
    color: var(--accent);
    background: color-mix(in srgb, currentColor 12%, var(--card));
  }
  [data-outcome="error"] .icon, [data-outcome="invalid"] .icon { color: var(--danger); }
  h1 { margin: 0; font-size: clamp(1.5rem, 5vw, 1.875rem); line-height: 1.13; letter-spacing: -.035em; text-wrap: balance; }
  p { margin: 0; }
  dl {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr);
    gap: 12px;
    margin: 0;
    padding: 10px 12px;
    border-radius: 8px;
    background: var(--detail);
    font-size: .8125rem;
    text-align: start;
  }
  dt { color: var(--muted); }
  dd { margin: 0; font-weight: 600; text-align: end; overflow-wrap: anywhere; }
  footer { display: grid; justify-items: center; gap: 16px; margin-top: 20px; }
  footer p { color: var(--muted); font-size: .875rem; text-wrap: balance; }
  h1 + dl { margin-top: 24px; }
  button {
    min-height: 44px;
    padding: 0 16px;
    border: 0;
    border-radius: 8px;
    background: var(--control);
    color: var(--ink);
    font: 600 .875rem/1.25 Inter, system-ui, sans-serif;
    cursor: pointer;
  }
  button:hover { background: var(--hover); }
  button:focus-visible { outline: 1px solid var(--focus-ring); outline-offset: 2px; }
`;
const script = `
  const button = document.getElementById("close-tab");
  button.addEventListener("click", () => {
    window.close();
    document.getElementById("close-hint").textContent = document.getElementById("manual-close").content.textContent;
  });
  button.hidden = false;
  history.replaceState(null, "", "${oauthPaths.callback}");
`;
const icons: Record<Outcome, string> = {
  success: 'm5 12 4 4L19 6',
  cancelled: 'm6 6 12 12M18 6 6 18',
  invalid: 'M12 6v7m0 5h.01',
  error: 'M12 6v7m0 5h.01',
};
const status: Record<Outcome, number> = { success: 200, cancelled: 200, invalid: 400, error: 500 };
const cspHash = (value: string): string => "'sha256-" + createHash('sha256').update(value).digest('base64') + "'";
const csp = `default-src 'none'; script-src ${cspHash(script)}; style-src ${cspHash(styles)}; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;

function preferredLanguage(header: string): Language {
  let language: Language = 'en';
  let bestWeight = 0;
  for (const range of header.toLowerCase().split(',')) {
    const match = /^\s*(en|ru)(?:-[a-z\d]+)*(?:\s*;\s*q=(0(?:\.\d{0,3})?|1(?:\.0{0,3})?))?\s*$/u.exec(range);
    const weight = Number(match?.[2] ?? 1);
    if (match && weight > bestWeight) {
      language = match[1] === 'ru' ? 'ru' : 'en';
      bestWeight = weight;
    }
  }
  return language;
}

function escapeText(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

export function renderCallbackPage(outcome: Outcome, language: Language, serverHost: string): string {
  const text = copy[language];
  const title = text[outcome];
  return `<!doctype html>
<html lang="${language}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title}</title>
  <link rel="icon" href="${mark}">
  <style>${styles}</style>
</head>
<body>
  <main>
    <div class="brand"><img src="${mark}" width="26" height="21" alt="">Helpra Design</div>
    <section class="card" data-outcome="${outcome}" aria-labelledby="result-title">
      <div class="icon" aria-hidden="true">
        <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
          <path d="${icons[outcome]}"/>
        </svg>
      </div>
      <h1 id="result-title">${title}</h1>
      ${outcome === 'success' ? `<dl><dt>${text.server}</dt><dd>${escapeText(serverHost)}</dd></dl>` : ''}
      <footer>
        <p id="close-hint" role="status">${outcome === 'success' || outcome === 'cancelled' ? text.returnTerminal : text.retry}</p>
        <button id="close-tab" type="button" hidden>${text.close}</button>
        <template id="manual-close">${text.manualClose}</template>
      </footer>
    </section>
  </main>
  <script>${script}</script>
</body>
</html>`;
}

export function sendCallbackPage(response: ServerResponse, outcome: Outcome, issuer: string, acceptLanguage = ''): void {
  const language = preferredLanguage(acceptLanguage);
  response.writeHead(status[outcome], {
    'Content-Type': 'text/html; charset=utf-8', 'Content-Language': language, Vary: 'Accept-Language',
    'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': csp, Connection: 'close',
  });
  response.end(renderCallbackPage(outcome, language, new URL(issuer).host));
}
