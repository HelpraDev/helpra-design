import "@helpra/ui/tokens.css";
import "@helpra/ui/styles.css";
import "../../src/ui/ui-motion.css";
import "../../src/ui/system/screen-constants.css";
import { createRoot } from 'react-dom/client';
import { ScreenConstantsSection } from '../../src/ui/system/ScreenConstantsSection.js';

createRoot(document.body).render(<ScreenConstantsSection
  state={{ status: 'ready', registry: { source: '{}', constants: {} } }}
  entries={[
    { id: 'radius.primary', value: '8px', category: 'radius', archived: false },
    { id: 'radius.legacy', value: '12px', category: 'radius', archived: true },
  ]}
  query="" tokens={new Map()} onCopy={() => undefined} onRetry={() => undefined}
/>);
