export const motion = { fast: 120, base: 200, slow: 300, easing: 'cubic-bezier(0.2, 0, 0, 1)' } as const;
export const enterEasing = 'cubic-bezier(0.22, 1, 0.36, 1)';
export const exitEasing = 'cubic-bezier(0.4, 0, 1, 1)';
export const overlayMotion = {
  modal: { enter: 145, exit: 105, enterScale: '.982', exitScale: '.985' },
  popup: { enter: 110, exit: 80, enterScale: '.975', exitScale: '.98' },
} as const;
export const selectionMotion = { duration: 170, easing: 'cubic-bezier(0.2, 0.9, 0.2, 1)' } as const;
export const tabContentDuration = 115;
export const projectCollapseDuration = 135;
export const reducedMotionQuery = '(prefers-reduced-motion: reduce)';
