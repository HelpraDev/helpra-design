import { Component, createRef, type ComponentPropsWithoutRef, type ReactNode } from "react";
import { enterEasing, reducedMotionQuery, tabContentDuration } from "./motion.js";
import { createVisualCopy } from "./overlay-exit-surface.js";

interface FadingPanel {
  key: string;
  element: HTMLElement;
  depth: number;
}

interface PanelSnapshot {
  outgoing: (FadingPanel & { opacity: number })[];
  height: number;
  initialOpacity: number;
  depth: number;
}

export function TabPanelContent({ className = "", children, ...props }: ComponentPropsWithoutRef<"div">) {
  return <div {...props} className={`motion-tab-panel ${className}`}>
    <div className="motion-tab-content">{children}</div>
  </div>;
}

/** Capture the outgoing DOM before React changes it, including when Tabs swaps the active panel. */
export class TabPanelTransition extends Component<{ active: string; children: ReactNode; animateHeight?: boolean }, Record<string, never>, PanelSnapshot | null> {
  private readonly root = createRef<HTMLDivElement>();
  private preference: MediaQueryList | undefined;
  private cleanup: (() => void) | undefined;
  private outgoing: FadingPanel[] = [];

  private content() {
    return this.root.current?.querySelector<HTMLElement>('.motion-tab-content:not(.motion-tab-outgoing)');
  }

  private onMotionPreference = () => {
    if (this.preference?.matches) this.cleanup?.();
  };

  componentDidMount() {
    this.preference = matchMedia(reducedMotionQuery);
    this.preference.addEventListener('change', this.onMotionPreference);
  }

  componentWillUnmount() {
    this.preference?.removeEventListener('change', this.onMotionPreference);
    this.cleanup?.();
  }

  getSnapshotBeforeUpdate(previous: Readonly<{ active: string }>): PanelSnapshot | null {
    if (previous.active === this.props.active || this.preference?.matches) return null;
    const inner = this.content();
    const wrapper = inner?.parentElement;
    if (!inner || !wrapper || !inner.offsetHeight) return null;
    const { copy } = createVisualCopy(inner, true);
    copy.classList.add('motion-tab-outgoing');
    copy.style.removeProperty('position');
    const outgoing = [
      { key: previous.active, element: copy, depth: Number(inner.style.zIndex), opacity: Number(getComputedStyle(inner).opacity) },
      ...this.outgoing.map(panel => ({ ...panel, opacity: Number(getComputedStyle(panel.element).opacity) })),
    ];
    const next = this.props.active;
    const returning = outgoing.find(panel => panel.key === next);
    return {
      outgoing: outgoing.filter(panel => panel.key !== next && panel.opacity > 0),
      height: wrapper.offsetHeight,
      initialOpacity: returning?.opacity ?? 0,
      // A new panel starts behind existing layers. A returning panel takes its snapshot's place.
      depth: returning?.depth ?? Math.min(...outgoing.map(panel => panel.depth)) - 1,
    };
  }

  componentDidUpdate(_previous: unknown, _state: unknown, snapshot: PanelSnapshot | null) {
    if (!snapshot) return;
    this.cleanup?.();
    const inner = this.content();
    const wrapper = inner?.parentElement;
    if (!inner || !wrapper || this.preference?.matches) return;

    const fade: KeyframeAnimationOptions = { duration: tabContentDuration, fill: 'both' };
    const previousIsolation = wrapper.style.isolation;
    const fixedHeight = this.props.animateHeight === false;
    const previousOverflow = wrapper.style.overflow;
    wrapper.style.isolation = 'isolate';
    // The outgoing copy must stay out of the anchored picker's scroll height.
    if (fixedHeight) wrapper.style.overflow = 'clip';
    inner.style.position = 'relative';
    inner.style.zIndex = String(snapshot.depth);
    this.outgoing = snapshot.outgoing;
    const outgoingFades = snapshot.outgoing.map(({ element, depth, opacity }) => {
      element.style.zIndex = String(depth);
      wrapper.append(element);
      return element.animate({ opacity: [opacity, 0] }, fade);
    });
    const entrance = inner.animate({ opacity: [snapshot.initialOpacity, 1] }, fade);
    // An anchored picker needs its final size immediately so a row stays under the pointer.
    const height = fixedHeight ? snapshot.height : inner.offsetHeight;
    const heightMotion = height === snapshot.height ? undefined : wrapper.animate([
      { height: `${snapshot.height}px`, overflow: 'clip' }, { height: `${height}px`, overflow: 'clip' },
    ], { duration: tabContentDuration, easing: enterEasing });
    const resize = heightMotion && new ResizeObserver(() => {
      // Live content (for example a validation message) must fit immediately.
      if (inner.offsetHeight !== height) heightMotion.cancel();
    });
    resize?.observe(inner);

    const clean = () => {
      resize?.disconnect();
      heightMotion?.cancel();
      entrance.cancel();
      wrapper.style.isolation = previousIsolation;
      if (fixedHeight) wrapper.style.overflow = previousOverflow;
      inner.style.removeProperty('position');
      inner.style.removeProperty('z-index');
      outgoingFades.forEach(animation => animation.cancel());
      snapshot.outgoing.forEach(({ element }) => element.remove());
      if (this.cleanup === clean) {
        this.outgoing = [];
        this.cleanup = undefined;
      }
    };
    this.cleanup = clean;
    entrance.addEventListener('finish', clean, { once: true });
  }

  render() {
    return <div className="sliding-rail-host" ref={this.root}>{this.props.children}</div>;
  }
}
