import { idSchema, type Diagnostic } from './common.js';

const messages = {
  checkpoint_unavailable: 'An immutable topology continuation is unavailable.',
  topology_metadata_omitted: 'Oversized topology metadata was omitted.',
  topology_annotations_omitted: 'Some annotations on this page could not be included.',
} as const;

export function topologyWarning(code: keyof typeof messages, targetId?: string): Diagnostic {
  return { code, message: messages[code], severity: 'warning', ...(targetId ? { targetId } : {}) };
}

export function visualTopologyWarnings(warnings: readonly Diagnostic[]): Diagnostic[] {
  return warnings.flatMap(({ code, targetId }) => {
    switch (code) {
      case 'checkpoint_unavailable':
      case 'topology_metadata_omitted':
        return [topologyWarning(code)];
      case 'topology_annotations_omitted': {
        const page = idSchema.safeParse(targetId);
        return page.success ? [topologyWarning(code, page.data)] : [];
      }
      default: return [];
    }
  });
}
