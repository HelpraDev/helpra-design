import { useLayoutEffect, type RefObject } from "react";

const topControls = ".canvas-breadcrumb, .zoom-control";
const leftDrawer = ".canvas-nav-panel";
const rightDrawers = ".inspector-panel, .approvals-panel";
const bottomControls = ".editor-toolbar";
const chrome = `${topControls}, ${leftDrawer}, ${rightDrawers}, ${bottomControls}`;
const clearance = 16;
const readableWidth = 220;
const drawerScrollRoom = 56;
const drawerLimit = "--canvas-empty-drawer-limit";

type Area = Pick<DOMRectReadOnly, "left" | "right" | "top" | "bottom">;
type Drawer = { element: HTMLElement; top: number };

function measureSpace(surface: DOMRect, controls: Set<HTMLElement>, toasts: Element | null) {
  const left = surface.left + clearance;
  const right = surface.right - clearance;
  let top = surface.top + clearance;
  let bottom = surface.bottom - clearance;
  let besideLeft = left;
  let besideRight = right;
  const drawers: Drawer[] = [];

  for (const control of controls) {
    const box = control.getBoundingClientRect();
    const style = getComputedStyle(control);
    if (!box.width || style.visibility === "hidden") continue;
    if (control.matches(topControls)) top = Math.max(top, box.bottom + clearance);
    else if (control.matches(bottomControls)) bottom = Math.min(bottom, box.top - clearance);
    else {
      // CanvasPanel travels horizontally. Use the settled edge even during entry or exit.
      const travel = Number.parseFloat(style.translate) || 0;
      if (control.matches(leftDrawer)) besideLeft = Math.max(besideLeft, Math.round(box.right - travel) + clearance);
      else besideRight = Math.min(besideRight, Math.round(box.left - travel) - clearance);
      drawers.push({ element: control, top: box.top });
    }
  }

  const toast = toasts?.getBoundingClientRect();
  if (toast?.height && toast.left < right && toast.right > left) {
    bottom = Math.min(bottom, toast.top - clearance);
  }
  const full = { left, right, top, bottom: Math.max(top, bottom) };
  const beside = besideRight - besideLeft >= Math.min(readableWidth, right - left)
    ? { ...full, left: besideLeft, right: besideRight } : null;
  return { full, beside, drawers };
}

function belowDrawers(area: Area, drawers: Drawer[]): Area {
  const top = Math.max(area.top, ...drawers.map(({ element }) => element.getBoundingClientRect().bottom + clearance));
  return { ...area, top, bottom: Math.max(area.bottom, top) };
}

function setDrawerLimits(drawers: Drawer[], end?: number): void {
  for (const { element, top } of drawers) {
    if (end === undefined) element.style.removeProperty(drawerLimit);
    else element.style.setProperty(drawerLimit, `${Math.max(0, end - top)}px`);
  }
}

function placeEmptyStatus(status: HTMLDivElement, bounds: DOMRect, space: ReturnType<typeof measureSpace>,
  body: HTMLElement, icon: HTMLElement, state: HTMLElement): void {
  const setWidth = (area: Area) => {
    status.style.left = `${area.left - bounds.left}px`;
    status.style.right = `${bounds.right - area.right}px`;
  };
  let beside = space.beside;
  setWidth(beside ?? space.full);
  let copyHeight = body.getBoundingClientRect().height;
  const height = space.full.bottom - space.full.top;
  if (beside && space.drawers.length && copyHeight > height) {
    beside = null;
    setWidth(space.full);
    copyHeight = body.getBoundingClientRect().height;
  }

  const decoratedHeight = copyHeight + Number.parseFloat(getComputedStyle(icon).height) +
    Number.parseFloat(getComputedStyle(state).rowGap);
  const startWithScrollRoom = beside ? space.full.top : Math.max(space.full.top, ...space.drawers.map(({ element, top }) =>
    top + (element.firstElementChild?.getBoundingClientRect().height ?? 0) + drawerScrollRoom + clearance));
  const compact = decoratedHeight > space.full.bottom - startWithScrollRoom;
  status.toggleAttribute("data-compact", compact);
  const messageHeight = compact ? copyHeight : decoratedHeight;
  // Keep a comfortable band below tall drawers and enlarge it when the copy needs more room.
  const drawerEnd = Math.min(space.full.top + height * 0.6, space.full.bottom - messageHeight - clearance);
  setDrawerLimits(space.drawers, beside ? undefined : drawerEnd);
  const area = beside ?? belowDrawers(space.full, space.drawers);
  status.style.top = `${area.top - bounds.top}px`;
  status.style.bottom = `${bounds.bottom - area.bottom}px`;
}

export function useCanvasStatusLayout(statusRef: RefObject<HTMLDivElement | null>,
  surfaceRef?: RefObject<HTMLElement | null>): void {
  useLayoutEffect(() => {
    const status = statusRef.current;
    const surface = surfaceRef ? surfaceRef.current : status?.closest(".workspace");
    const shell = surface?.closest(".canvas-view");
    if (!status || !surface || !shell) return;

    const fixed = Boolean(surfaceRef);
    if (fixed) surface.setAttribute("data-canvas-status-loading", "");
    const state = status.querySelector<HTMLElement>(".empty-state");
    const body = state?.querySelector<HTMLElement>(".helpra-state__body");
    const icon = state?.querySelector<HTMLElement>(".helpra-state__icon");
    const toasts = shell.ownerDocument.querySelector(".toast-stack");
    const root = shell.ownerDocument.documentElement;
    let controls = new Set<HTMLElement>();
    let frame = 0;
    const place = () => {
      const bounds = surface.getBoundingClientRect();
      const space = measureSpace(bounds, controls, toasts);
      if (fixed) {
        const area = space.beside ?? belowDrawers(space.full, space.drawers);
        status.style.setProperty("--canvas-status-x", `${(area.left + area.right) / 2}px`);
        status.style.setProperty("--canvas-status-y", `${(area.top + area.bottom) / 2}px`);
        status.style.setProperty("--canvas-status-width", `${Math.max(0, area.right - area.left)}px`);
        status.style.setProperty("--canvas-status-height", `${area.bottom - area.top}px`);
      } else if (state && body && icon) placeEmptyStatus(status, bounds, space, body, icon, state);
    };
    const schedule = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        place();
      });
    };
    const reflow = () => {
      cancelAnimationFrame(frame);
      frame = 0;
      place();
    };
    const resize = new ResizeObserver(schedule);
    const surfaceResize = new ResizeObserver(reflow);
    const syncControls = () => {
      const next = new Set(shell.querySelectorAll<HTMLElement>(chrome));
      for (const control of controls) {
        if (next.has(control)) continue;
        resize.unobserve(control);
        if (!fixed) control.style.removeProperty(drawerLimit);
      }
      for (const control of next) if (!controls.has(control)) resize.observe(control);
      controls = next;
    };
    // Drawers keep their footprint until the exit animation removes them.
    const mutations = new MutationObserver(records => {
      if (records.some(record => record.type === "childList")) syncControls();
      reflow();
    });
    mutations.observe(shell, { subtree: true, childList: true });
    // The toaster publishes its height here before the lifted toolbar is painted.
    mutations.observe(root, { attributes: true, attributeFilter: ["style"] });
    surfaceResize.observe(surface);
    if (body) resize.observe(body);
    if (toasts) resize.observe(toasts);
    syncControls();
    place();
    return () => {
      cancelAnimationFrame(frame);
      resize.disconnect();
      surfaceResize.disconnect();
      mutations.disconnect();
      if (fixed) {
        surface.removeAttribute("data-canvas-status-loading");
        for (const property of ["x", "y", "width", "height"]) status.style.removeProperty(`--canvas-status-${property}`);
      } else for (const control of controls) control.style.removeProperty(drawerLimit);
    };
  }, [statusRef, surfaceRef]);
}
