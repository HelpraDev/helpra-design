import { Button as UiButton } from "@helpra/ui/primitives";
import { HOME_RECENTS_LIMIT } from "../contracts/recents.js";
import { publicSandbox } from "./publicSandbox.js";
import { useContextMenuResolver } from "./ContextMenu.js";
import type { RecentItem } from "./homeModels.js";
import { useWorkbenchLanguage } from "./workbenchI18n.js";
import { formatRelativeTime } from "./formatRelativeTime.js";

export type RecentCanvasItem = Extract<RecentItem, { kind: "canvas" }>;

export type RecentCanvasScene = "works" | "business" | "design";

export interface ResolvedCanvasScene {
  scene: RecentCanvasScene;
  theme?: "dark" | "light";
}

const CANONICAL_DESIGN_PROJECT_IDS = new Set([
  "project-helpra-design-demo",
]);
const CANONICAL_DESIGN_CANVAS_IDS = new Set([
  "canvas-helpra-design",
]);

function sceneByKeywords(text: string): ResolvedCanvasScene | null {
  const normalized = text.toLowerCase();
  const isWorks = /(?:^|[^a-z0-9])(works|workspace)(?:$|[^a-z0-9])/.test(normalized);
  const isBusiness = /(?:^|[^a-z0-9а-яё])(business|админ[а-яё]*|admin)(?:$|[^a-z0-9а-яё])/.test(normalized);
  const isDesign = /helpra[-_\s]+design/.test(normalized);

  if (isDesign && !isWorks && !isBusiness) return { scene: "design" };
  if (isWorks) return { scene: "works", theme: "dark" };
  if (isBusiness) return { scene: "business", theme: "light" };
  return null;
}

export function resolveCanvasScene(
  item: Pick<RecentCanvasItem, "workingCopyId" | "projectId" | "canvasId" | "projectName" | "canvasName">,
): ResolvedCanvasScene {
  // The built-in design scene takes priority over keyword matching.
  if (
    CANONICAL_DESIGN_PROJECT_IDS.has(item.projectId) ||
    CANONICAL_DESIGN_CANVAS_IDS.has(item.canvasId)
  ) {
    return { scene: "design" };
  }
  // Project and canvas IDs survive renames.
  const byIdSlug = sceneByKeywords(`${item.projectId} ${item.canvasId}`);
  if (byIdSlug) return byIdSlug;
  if (/(?:^|[^a-z0-9])design(?:$|[^a-z0-9])/i.test(item.projectId)) {
    return { scene: "design" };
  }

  const byWorkingCopy = sceneByKeywords(item.workingCopyId);
  if (byWorkingCopy) return byWorkingCopy;
  const byName = sceneByKeywords(`${item.projectName} ${item.canvasName}`);
  if (byName) return byName;

  // Assign a stable scene to projects with no recognized keywords.
  let hash = 0;
  const seed = `${item.projectId}:${item.canvasId}`;
  for (let i = 0; i < seed.length; i += 1) hash = (hash * 31 + seed.charCodeAt(i)) | 0;
  const variant = Math.abs(hash) % 3;
  if (variant === 0) return { scene: "works", theme: "dark" };
  if (variant === 1) return { scene: "business", theme: "light" };
  return { scene: "design" };
}

function CanvasPreviewThumb({ item }: { item: RecentCanvasItem }) {
  const { scene, theme } = publicSandbox ? { scene: "design", theme: undefined } : resolveCanvasScene(item);

  return (
    <span
      className="recent-thumb recent-thumb-canvas"
      data-scene={scene}
      data-theme={theme}
      aria-hidden="true"
    >
      {scene === "works" ? (
        <svg viewBox="0 0 280 175" focusable="false">
          <rect width="280" height="175" fill="var(--surface-panel-strong)" />
          <rect x="12" y="14" width="256" height="147" rx="7" fill="var(--panel)" />
          <path d="M72 15v145M199 15v145M73 32h194" className="mini-hairline" />
          <g className="mini-brand">
            <circle cx="23" cy="25" r="3" />
            <path d="M30 25h25" />
          </g>
          <path d="M83 24h37m7 0h16m68 0h25" className="mini-line" />
          <path d="M20 44h5m5 0h21m-31 12h5m5 0h27m-37 12h5m5 0h16" className="mini-line" />
          <rect x="17" y="80" width="50" height="11" rx="3" fill="var(--selectable-selected-bg)" />
          <path d="M21 85h4m5 0h21" className="mini-brand" />
          <path d="M21 99h4m5 0h19m-28 10h4m5 0h24m-33 41h4m5 0h15" className="mini-line" />
          <path d="M83 45h53" className="mini-title" />
          <path d="M83 56h71m-71 5h59" className="mini-line" />
          <rect x="82" y="72" width="103" height="39" rx="3" fill="var(--card-bg)" />
          <path d="M89 79h28m9 0h35m-72 9h22m15 0h42m-79 9h28m9 0h37" className="mini-line" />
          <path d="M83 122h51m-51 10h94m-94 5h66" className="mini-line" />
          <rect x="216" y="60" width="45" height="24" rx="5" fill="var(--bubble-out-bg)" />
          <path d="M222 68h30m-30 6h22" className="mini-line" />
          <rect x="205" y="92" width="50" height="30" rx="5" fill="var(--card-bg)" />
          <path d="M211 99h28m-28 6h35m-35 6h24" className="mini-line" />
          <rect x="204" y="142" width="57" height="11" rx="5" fill="var(--surface-panel-strong)" />
          <circle cx="253" cy="147.5" r="2" fill="var(--logo-copper)" />
        </svg>
      ) : scene === "business" ? (
        <svg viewBox="0 0 280 175" focusable="false">
          <rect width="280" height="175" fill="var(--surface-panel-strong)" />
          <rect x="12" y="14" width="256" height="147" rx="7" fill="var(--panel)" />
          <path d="M75 15v145m1-128h190" className="mini-hairline" />
          <g className="mini-brand">
            <circle cx="23" cy="25" r="3" />
            <path d="M30 25h26" />
          </g>
          <path d="M84 25h29" className="mini-line" />
          <path d="M21 44h4m6 0h23m-33 12h4m6 0h29m-39 12h4m6 0h17" className="mini-line" />
          <rect x="17" y="81" width="52" height="12" rx="3" fill="var(--selectable-selected-bg)" />
          <path d="M21 87h4m6 0h21" className="mini-brand" />
          <path d="M21 101h4m6 0h20m-30 11h4m6 0h27m-37 39h4m6 0h15" className="mini-line" />
          <path d="M85 43h60" className="mini-title" />
          <g fill="var(--card-in)">
            <rect x="84" y="53" width="54" height="18" rx="3" />
            <rect x="144" y="53" width="54" height="18" rx="3" />
            <rect x="204" y="53" width="54" height="18" rx="3" />
          </g>
          <path d="M90 59h17m43 0h22m38 0h15m-135 7h8m52 0h7m53 0h11" className="mini-line" />
          <rect x="84" y="78" width="174" height="10" rx="3" fill="var(--card-in)" />
          <g fill="var(--bg)">
            <rect x="84" y="97" width="174" height="12" rx="2" />
            <rect x="84" y="112" width="174" height="12" rx="2" />
            <rect x="84" y="127" width="174" height="12" rx="2" />
            <rect x="84" y="142" width="174" height="12" rx="2" />
          </g>
          <path d="M90 103h32m22 0h20m46 0h28m-148 15h41m13 0h14m52 0h18m-138 15h29m25 0h22m44 0h29m-149 15h35m19 0h18m48 0h22" className="mini-line" />
          <g fill="var(--note-label-green-dot)">
            <circle cx="188" cy="103" r="2.5" />
            <circle cx="188" cy="133" r="2.5" />
          </g>
          <g fill="var(--note-label-amber-dot)">
            <circle cx="188" cy="118" r="2.5" />
            <circle cx="188" cy="148" r="2.5" />
          </g>
        </svg>
      ) : (
        <svg viewBox="0 0 280 175" focusable="false">
          <rect width="280" height="175" fill="var(--surface-panel-strong)" />
          <rect x="24" y="14" width="232" height="147" rx="7" fill="var(--window)" />
          <g className="mini-brand">
            <circle cx="40" cy="27" r="3" />
            <path d="M47 27h27" />
          </g>
          <circle cx="220" cy="27" r="1.8" fill="var(--green)" />
          <path d="M226 27h13" className="mini-line" />
          <path d="M40 42h29" className="mini-title" />
          <rect x="39" y="50" width="46" height="25" rx="3" fill="var(--bg)" />
          <rect x="91" y="50" width="45" height="25" rx="3" fill="var(--note-label-copper-bg)" />
          <rect x="142" y="50" width="45" height="25" rx="3" fill="var(--segmented-track-bg)" />
          <rect x="193" y="50" width="47" height="25" rx="3" fill="var(--card-in)" />
          <path d="M45 57h11m-11 5h23m30-4h13m36 0h24m27 0h16m-173 23h25m26 0h34m17 0h22m27 0h32" className="mini-line" />
          <path d="M40 95h47" className="mini-title" />
          <rect x="166" y="99" width="24" height="8" rx="2" fill="var(--works-primary-bg)" />
          <path d="M173 101v4m-2-2h4" stroke="var(--works-primary-ink)" />
          <path d="M195 103h17m9 0h13" className="mini-line" />
          <g fill="var(--note-label-copper-dot)">
            <circle cx="43" cy="121.5" r="2.5" />
            <circle cx="43" cy="134.5" r="2.5" />
            <circle cx="43" cy="147.5" r="2.5" />
          </g>
          <path d="M51 121.5h38m-38 13h52m-52 13h43" className="mini-line" />
          <path d="m235 119 2 2-2 2m0 9 2 2-2 2m0 9 2 2-2 2" fill="none" className="mini-line" />
        </svg>
      )}
    </span>
  );
}

function DesignSystemThumb() {
  return (
    <span className="recent-thumb recent-thumb-ds" data-theme="light" aria-hidden="true">
      <span className="specimen-sheet">
        <span className="specimen-type">Aa</span>
        <span className="specimen-sample">
          <i />
          <b />
        </span>
        <span className="specimen-swatches">
          <i />
          <i data-theme="dark" />
          <i />
        </span>
      </span>
    </span>
  );
}

export function HomeRecents({
  items: history,
  onOpenCanvas,
  onOpenDesignSystem,
}: {
  items: RecentItem[];
  onOpenCanvas: (workingCopyId: string, canvasId: string, pageId?: string) => void;
  onOpenDesignSystem: (systemId: string) => void;
}) {
  const { language, t } = useWorkbenchLanguage();
  const items = history.slice(0, HOME_RECENTS_LIMIT);
  const open = (item: RecentItem) => {
    if (item.kind === "design_system") onOpenDesignSystem(item.systemId);
    else onOpenCanvas(item.workingCopyId, item.canvasId, item.pageId);
  };
  useContextMenuResolver(20, (_event, target) => {
    const card = target instanceof Element ? target.closest<HTMLElement>("[data-recent-index]") : null;
    const item = card && items[Number(card.dataset.recentIndex)];
    return item ? [{ id: "open-recent", label: t("open"), icon: "arrowRight", onSelect: () => open(item) }] : null;
  });
  if (!items.length) return null;
  const nowMs = Date.now();

  return (
    <section className="home-recents" aria-label={t("recents")}>
      <h2 className="home-section-label">{t("recents")}</h2>
      <ul className="recent-grid">
        {items.map((item, index) => {
          const openedAgo = formatRelativeTime(item.openedAt, nowMs, language);
          if (item.kind === "design_system") {
            const meta = [t("designSystem"), publicSandbox ? undefined : item.systemId, openedAgo]
              .filter(Boolean)
              .join(" · ");
            return (
              <li key={`ds:${item.systemId}`}>
                <UiButton variant="ghost" size="sm"
                  type="button"
                  className="recent-card"
                  data-recent-index={index}
                  onClick={() => open(item)}
                >
                  <DesignSystemThumb />
                  <strong className="recent-card-title truncate">{item.name}</strong>
                  <small className="recent-card-meta truncate">{meta}</small>
                </UiButton>
              </li>
            );
          }
          const meta = [t("canvasLabel"), publicSandbox ? undefined : item.projectName, item.pageName, openedAgo]
            .filter(Boolean)
            .join(" · ");
          return (
            <li key={`project:${item.projectId}`}>
              <UiButton variant="ghost" size="sm"
                type="button"
                className="recent-card"
                data-recent-index={index}
                onClick={() => open(item)}
              >
                <CanvasPreviewThumb item={item} />
                <strong className="recent-card-title truncate">{publicSandbox ? item.projectName : item.canvasName}</strong>
                <small className="recent-card-meta truncate">{meta}</small>
              </UiButton>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
