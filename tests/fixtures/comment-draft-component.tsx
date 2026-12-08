import { createRoot } from 'react-dom/client';
import { DesignClient } from '../../src/ui/api.js';
import { CommentDraftForm, useCommentDraft } from '../../src/ui/CommentDraftForm.js';
import { useAutomaticCommentAttachment } from '../../src/ui/useAutomaticCommentAttachment.js';

const client = new DesignClient('', location.origin);
const copy = 'fixture-copy';
let finishCapture: () => void;
const captureReady = new Promise<void>(resolve => { finishCapture = resolve; });
const withRegion = new URLSearchParams(location.search).has('region');

function Fixture() {
  const capture = useAutomaticCommentAttachment(client, copy, withRegion ? 'region' : null, async () => {
    await captureReady;
    return { file: new File(['captured bytes'], 'region.png', { type: 'image/png' }), metadata: undefined };
  }, 'Capture failed');
  const draft = useCommentDraft(client, copy, {
    enabled: false,
    autoAttachment: withRegion ? { image: capture.image, pending: capture.pending ? 'Capturing region' : undefined } : undefined,
  });

  return <>
    {withRegion && <button type="button" onClick={() => finishCapture()}>Finish capture</button>}
    <CommentDraftForm draft={draft} label="Draft text" placeholder="Comment" blocked={false} alwaysShowOptions
      create={async input => {
        const response = await fetch('/submit', { method: 'POST', body: JSON.stringify(input.attachmentIds) });
        throw new Error(await response.text());
      }} />
  </>;
}

const root = document.getElementById('fixture');
if (!root) throw new Error('Missing comment draft fixture');
void client.identify().then(() => createRoot(root).render(<Fixture />));
