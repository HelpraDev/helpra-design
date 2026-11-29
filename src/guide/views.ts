import { DesignError } from '../contracts/common.js';
import type { GuideBundle, GuideContent } from '../contracts/guide.types.js';
import { guideContentSchema, type OperationInput } from '../contracts/operations.js';
import { GUIDE_URI } from './guide.constants.js';

/** Views come from the validated allowlisted members, never Markdown headings. */
export function guideView(bundle: GuideBundle, input: OperationInput<'design_get_guide'>): GuideContent {
 const view = input.view ?? 'compact';
 let text = bundle.text;
 if (view !== 'full') {
  if (!bundle.sections?.length) throw new DesignError('publication_invalid', 'Validated guide sections are unavailable');
  if (view === 'index') text = bundle.sections.map(section => `${section.id}: ${section.path}`).join('\n');
  else {
   const section = bundle.sections.find(section => section.id === (view === 'compact' ? 'workflow' : input.section));
   if (!section) throw new DesignError('publication_invalid', 'Validated guide section is unavailable');
   text = section.text;
  }
 }
 const content = guideContentSchema.safeParse({ uri: GUIDE_URI, mimeType: 'text/markdown', guide: bundle.identity, text, view, ...(view === 'section' ? { section: input.section } : {}) });
 if (!content.success || !/\S/.test(bundle.text)) throw new DesignError('publication_invalid', 'The validated guide content is unavailable');
 return content.data;
}
