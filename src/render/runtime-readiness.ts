import type { PreviewEvent } from '../contracts/render.js';

type ScenarioWindow = Window & { __HELPRA_SCENARIO_READY__?: boolean | Promise<unknown> };
type PreviewStatus = Extract<PreviewEvent, { type: 'preview-status' }>['payload'];

/** Serialized with the SDK. Keep the first initialization failure for this document and its current subscriber. */
export function trackPreviewStatus(send: (type: string, payload: unknown) => void, waitForPreparation = false) {
  let requestId: string | null = null;
  let error: PreviewStatus['error'] = null;
  let prepared = false;
  let loadTurnComplete = false;
  const deferLoadCompletion = () => {
    window.setTimeout(() => { loadTurnComplete = true; }, 0);
  };
  // By pageshow, load handlers and their microtasks have queued their rejection reports.
  // A late SDK installation may already be inside load or past pageshow.
  if (document.readyState === 'complete') window.setTimeout(deferLoadCompletion, 0);
  else addEventListener('pageshow', deferLoadCompletion, { once: true });
  function publish() {
    if (requestId !== null) send('preview-status', { requestId, error } satisfies PreviewStatus);
  }
  function reportError(code: string, message: NonNullable<PreviewStatus['error']>) {
    send('diagnostic', { code, severity: 'error', message });
    if (prepared && loadTurnComplete) return;
    error ??= message;
    publish();
  }
  addEventListener('error', event => {
    if (event.target === window || event.target instanceof HTMLScriptElement) reportError('preview_script_error', 'Preview script error.');
  }, true);
  addEventListener('unhandledrejection', event => {
    // A scenario can also be declared after preparation, while an asset is still pending.
    if (event.promise === (window as ScenarioWindow).__HELPRA_SCENARIO_READY__) {
      event.preventDefault();
      return;
    }
    reportError('preview_unhandled_rejection', 'Unhandled promise rejection in preview.');
  });
  return {
    prepare() { prepared = true; },
    query(id: string, leaving: boolean) {
      if (leaving || (!prepared && (waitForPreparation || document.readyState !== 'complete'))) {
        send('preview-loading', { requestId: id });
        return;
      }
      requestId = id;
      publish();
    },
    revoke() {
      if (requestId !== null) send('preview-loading', { requestId });
      requestId = null;
      prepared = false;
    },
  };
}

/** Serialized with the preview SDK. Track asset/scenario preparation separately from visible paint. */
export async function publishDocumentReadiness(scenario: string, current: () => boolean, send: (type: string, payload: unknown) => void,
  onPrepared?: () => void) {
  const state = window as ScenarioWindow;
  // Observe an existing rejection now. Full readiness checks the latest signal after assets settle.
  void Promise.resolve(state.__HELPRA_SCENARIO_READY__).catch(() => {});
  const fonts = document.fonts;
  function neededForPresentation(image: HTMLImageElement) {
    if (image.loading !== 'lazy') return true;
    const { left, right, top, bottom } = image.getBoundingClientRect();
    return right > 0 && bottom > 0 && left < innerWidth && top < innerHeight;
  }
  const assets = Promise.resolve(fonts?.ready).then(() => {
    const visible: Promise<boolean>[] = [];
    const all = Array.from(document.images, image => {
      const decoded = image.decode().then(() => true, () => false);
      if (neededForPresentation(image)) visible.push(decoded);
      return decoded;
    });
    return { visible: Promise.all(visible), all: Promise.all(all) };
  });

  // Give visible assets a chance to paint before reveal. A stalled request may also delay window.load.
  let assetTimer: number | undefined;
  try {
    const budget = new Promise<void>(resolve => { assetTimer = window.setTimeout(resolve, 1000); });
    await Promise.race([assets.then(batch => batch.visible), budget]);
  } finally { window.clearTimeout(assetTimer); }
  if (!current()) return;
  // A hidden cross-process iframe receives no animation frames. Promote its prepared document
  // before waiting for paint, while preserving the stronger ready signal for visible consumers.
  onPrepared?.();
  send('document-prepared', null);
  await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  // Full readiness still accounts for every font and image, including deferred images after scrolling.
  const decoded = await assets.then(batch => batch.all);
  if (!current()) return;
  const scenarioSignal = state.__HELPRA_SCENARIO_READY__;
  let scenarioReady = false;
  if (scenarioSignal !== undefined) {
    let timer: number | undefined;
    try {
      const timeout = new Promise<false>(resolve => { timer = window.setTimeout(() => resolve(false), 5000); });
      scenarioReady = await Promise.race([scenarioSignal, timeout]) !== false;
    } catch { /* A rejected scenario leaves the preview available with a readiness notice. */ }
    finally { window.clearTimeout(timer); }
  }
  if (!current()) return;
  const fontsComplete = Boolean(fonts) && Array.from(fonts).every((font) => font.status !== 'error');
  const complete = fontsComplete && decoded.every(Boolean) && scenarioReady;
  if (!complete) {
   const reasons = [];
   if (!fontsComplete) reasons.push('Шрифты макета не загрузились.');
   if (decoded.includes(false)) reasons.push('Не удалось загрузить изображения макета.');
   if (!scenarioReady) reasons.push('Сценарий макета не подтвердил готовность.');
   send('diagnostic', { code: 'preview_readiness_incomplete', severity: 'warning', message: reasons.join(' ') });
  }
  send('ready', { scenario, complete, scroll: { x: scrollX, y: scrollY } });
}
