type TextBand = { start: number; end: number; shortest: number };
type TextFlow = { hasText: boolean; band?: TextBand };
type CapturedLayout = {
  style: CSSStyleDeclaration;
  children?: readonly Node[];
  generatedInFlow: boolean;
  intrinsic?: string;
};

/** Runs after cloning each visible subtree. Only its captured children contribute to sizing. */
export function createCaptureInlineLayout(readLimit: number) {
  const layouts = new WeakMap<Element, CapturedLayout>();
  const range = document.createRange();
  const empty: TextFlow = { hasText: false };
  let reads = 0;

  function intersect(a?: TextBand, b?: TextBand): TextBand | null | undefined {
    if (!a || !b) return a ?? b;
    const start = Math.max(a.start, b.start);
    const end = Math.min(a.end, b.end);
    const shortest = Math.min(a.shortest, b.shortest);
    // Mixed fonts on one baseline can have different ascent and descent.
    return end - start < shortest / 2 ? null : { start, end, shortest };
  }

  function textFlow(text: Text, horizontal: boolean): TextFlow | null {
    if (!text.data.trim()) return empty;
    if (reads >= readLimit) return null;
    reads++;
    range.selectNodeContents(text);
    let band: TextBand | undefined;
    for (const rect of range.getClientRects()) {
      if (!rect.width || !rect.height) continue;
      const fragment = horizontal
        ? { start: rect.top, end: rect.bottom, shortest: rect.height }
        : { start: rect.left, end: rect.right, shortest: rect.width };
      const overlap = intersect(band, fragment);
      if (!overlap) return null;
      band = overlap;
    }
    return band ? { hasText: true, band } : empty;
  }

  function inlineFlow(children: readonly Node[], horizontal: boolean): TextFlow | null {
    let band: TextBand | undefined;
    let hasText = false;
    for (const child of children) {
      const flow = inlineFragment(child, horizontal);
      if (!flow) return null;
      const overlap = intersect(band, flow.band);
      if (overlap === null) return null;
      band = overlap;
      hasText ||= flow.hasText;
    }
    return { hasText, band };
  }

  function inlineFragment(child: Node, horizontal: boolean): TextFlow | null {
    if (child instanceof Text) return textFlow(child, horizontal);
    if (!(child instanceof HTMLElement) || child instanceof HTMLBRElement) return null;
    const layout = layouts.get(child);
    if (!layout?.children || layout.generatedInFlow || layout.style.visibility !== 'visible') return null;
    const { display, verticalAlign, writingMode } = layout.style;
    if (!['inline', 'contents'].includes(display) || horizontal !== (writingMode === 'horizontal-tb')) return null;
    if (display === 'inline' && !hasFixedInlineSpacing(child.computedStyleMap?.())) return null;
    const flow = inlineFlow(layout.children, horizontal);
    // A superscript or other shifted inline box has its own baseline.
    return flow && display === 'inline' && !['baseline', '0px'].includes(verticalAlign) ? { hasText: flow.hasText } : flow;
  }

  function isAbsoluteLength(value: string): boolean {
    return /^-?\d+(?:\.\d+)?px$/.test(value);
  }

  function hasFixedInlineSpacing(computed?: StylePropertyMapReadOnly): boolean {
    return ['margin-inline-start', 'margin-inline-end', 'padding-inline-start', 'padding-inline-end']
      .every(name => isAbsoluteLength(computed?.get(name)?.toString() ?? ''));
  }

  function* inFlowChildren(children: readonly Node[]): Generator<Node> {
    // Slot entries already contain their assigned nodes or fallback from the clone.
    const stack = [children.values()];
    while (stack.length) {
      const next = stack.at(-1)?.next();
      if (!next || next.done) {
        stack.pop();
        continue;
      }
      const child = next.value;
      const layout = child instanceof Element ? layouts.get(child) : undefined;
      if (layout?.style.display === 'contents') {
        if (layout.children && !layout.generatedInFlow) stack.push(layout.children.values());
        else yield child;
        continue;
      }
      if (layout && (layout.style.display === 'none' || ['absolute', 'fixed'].includes(layout.style.position))) continue;
      yield child;
    }
  }

  function sameInlineSize(first: number, second: number): boolean {
    return Math.abs(first - second) <= 1 / 64;
  }

  function usesAuthoredInlineSize(authored: string, style: CSSStyleDeclaration): boolean {
    // The used value may already reflect shrinkage in the original container.
    return isAbsoluteLength(authored) && sameInlineSize(parseFloat(authored), parseFloat(style.inlineSize));
  }

  function inlinePaddingAndBorder(style: CSSStyleDeclaration): number {
    return parseFloat(style.paddingInlineStart) + parseFloat(style.paddingInlineEnd) +
      parseFloat(style.borderInlineStartWidth) + parseFloat(style.borderInlineEndWidth);
  }

  function soleInFlowBox(children: readonly Node[], collapseWhitespace: boolean): Element | undefined {
    let box: Element | undefined;
    for (const child of inFlowChildren(children)) {
      if (child instanceof Text && collapseWhitespace && /^[ \t\n\f\r]*$/.test(child.data)) continue;
      if (!(child instanceof Element) || box) return;
      box = child;
    }
    return box;
  }

  function hasFixedAutoBase(layout: CapturedLayout): boolean {
    let wrapper = layout;
    // One fixed box can establish the natural width of a simple flow wrapper.
    // Walk nested wrappers without remeasuring their text or using the JS stack.
    while (wrapper.children && !wrapper.generatedInFlow && ['block', 'flow-root', 'inline-block'].includes(wrapper.style.display)) {
      const outer = wrapper.style;
      if (outer.aspectRatio !== 'auto' || outer.textIndent !== '0px' || /\b(?:size|inline-size|strict)\b/.test(outer.contain)) return false;
      const child = soleInFlowBox(wrapper.children, outer.whiteSpaceCollapse === 'collapse');
      const inner = child && layouts.get(child);
      if (!child || !inner) return false;
      const { style } = inner;
      if (style.writingMode !== outer.writingMode || style.display === 'contents' || style.cssFloat !== 'none' ||
        (style.display === 'inline' && !(child instanceof SVGSVGElement || child instanceof HTMLImageElement))) return false;
      const computed = child.computedStyleMap?.();
      if (!hasFixedInlineSpacing(computed)) return false;
      const contentSize = parseFloat(outer.inlineSize) - (outer.boxSizing === 'border-box' ? inlinePaddingAndBorder(outer) : 0);
      const childMarginBox = parseFloat(style.inlineSize) + (style.boxSizing === 'border-box' ? 0 : inlinePaddingAndBorder(style)) +
        parseFloat(style.marginInlineStart) + parseFloat(style.marginInlineEnd);
      if (!sameInlineSize(contentSize, childMarginBox)) return false;
      const authored = computed?.get('inline-size')?.toString() ?? '';
      if (usesAuthoredInlineSize(authored, style)) return true;
      if (authored !== 'auto') return false;
      wrapper = inner;
    }
    return false;
  }

  function stableFlexItem(child: Node): CapturedLayout | undefined {
    if (!(child instanceof Element)) return;
    const layout = layouts.get(child);
    if (!layout) return;
    const { style } = layout;
    if (style.display === 'contents' || style.flexGrow !== '0' || style.flexBasis !== 'auto') return;
    const computed = child.computedStyleMap?.();
    if (!hasFixedInlineSpacing(computed) ||
      !(style.minInlineSize === 'auto' || isAbsoluteLength(style.minInlineSize)) ||
      !(style.maxInlineSize === 'none' || isAbsoluteLength(style.maxInlineSize))) return;
    if (layout.intrinsic) return layout;
    const authored = computed?.get('inline-size')?.toString() ?? '';
    if (usesAuthoredInlineSize(authored, style) || (authored === 'auto' && hasFixedAutoBase(layout))) return layout;
  }

  function hasFlexLabel(style: CSSStyleDeclaration, children: readonly Node[], horizontal: boolean): boolean {
    if (!style.flexDirection.startsWith('row') || style.flexWrap !== 'nowrap' ||
      !(style.columnGap === 'normal' || isAbsoluteLength(style.columnGap))) return false;
    let hasText = false;
    let textRun: Text[] = [];
    for (const child of inFlowChildren(children)) {
      if (child instanceof Text) {
        textRun.push(child);
        continue;
      }
      const item = stableFlexItem(child);
      if (!item) return false;
      // Consecutive text nodes make one anonymous flex item. Other items may
      // align at different heights and don't share its line boxes.
      const flow = inlineFlow(textRun, horizontal);
      if (!flow) return false;
      hasText ||= flow.hasText || item.intrinsic !== undefined;
      textRun = [];
    }
    const flow = inlineFlow(textRun, horizontal);
    return Boolean(flow && (hasText || flow.hasText));
  }

  function preferredInlineSize(node: HTMLElement, style: CSSStyleDeclaration, parent?: CSSStyleDeclaration): string | undefined {
    // Grid tracks are already serialized at their live sizes.
    if (style.aspectRatio !== 'auto' || style.visibility !== 'visible' ||
      ['inline', 'contents'].includes(style.display) || style.display.endsWith('grid')) return;
    const computed = node.computedStyleMap?.();
    const size = computed?.get('inline-size')?.toString();
    if (!size || !/^(auto|min-content|max-content|fit-content)$/.test(size)) return;

    const positioned = style.position === 'absolute' || style.position === 'fixed';
    const flex = !positioned && parent?.display.endsWith('flex') ? parent : undefined;
    const grid = !positioned && parent?.display.endsWith('grid') ? parent : undefined;
    const horizontal = style.writingMode === 'horizontal-tb';
    if ((flex || grid) && horizontal !== (parent?.writingMode === 'horizontal-tb')) return;
    const flexRow = flex?.flexDirection.startsWith('row');
    if (flexRow && (style.flexGrow !== '0' || !['auto', 'content'].includes(style.flexBasis))) return;
    if (size !== 'auto') return size;

    if (positioned) {
      if (computed?.get('inset-inline-start')?.toString() === 'auto' || computed?.get('inset-inline-end')?.toString() === 'auto') return size;
    } else if ((flex && !flexRow) || grid) {
      const self = grid ? style.justifySelf : style.alignSelf;
      const alignment = self === 'auto' ? (grid ? grid.justifyItems : flex?.alignItems) : self;
      if (alignment !== 'normal' && alignment !== 'stretch') return size;
    } else if (flexRow || style.cssFloat !== 'none' || style.display.startsWith('inline-') ||
      (node instanceof HTMLButtonElement && style.display === 'flow-root')) return size;
  }

  return function record(node: Element, style: CSSStyleDeclaration, children: readonly Node[] | undefined, generatedInFlow: boolean,
    parent?: CSSStyleDeclaration): string | undefined {
    const preferred = children && node instanceof HTMLElement && !generatedInFlow && preferredInlineSize(node, style, parent);
    let intrinsic: string | undefined;
    if (preferred && children) {
      const horizontal = style.writingMode === 'horizontal-tb';
      const hasLabel = style.display.endsWith('flex')
        ? hasFlexLabel(style, children, horizontal)
        : inlineFlow(children, horizontal)?.hasText;
      if (hasLabel) intrinsic = preferred;
    }
    layouts.set(node, { style, children, generatedInFlow, intrinsic });
    return intrinsic;
  };
}
