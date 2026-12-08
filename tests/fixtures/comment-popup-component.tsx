import { useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { Thread } from '../../src/contracts/review.js';
import { DesignClient } from '../../src/ui/api.js';
import { CommentPopup } from '../../src/ui/CommentPopup.js';
import { useThreadReplyDrafts } from '../../src/ui/useThreadReplyDrafts.js';
import { useCommentSubmissions, type CommentSubmission } from '../../src/ui/useCommentSubmissions.js';

const client = new DesignClient('', 'https://comment-component.test');
const deletedIds = new Set<string>();
const thread = {
  schemaVersion: 1, projectId: 'project', id: 'thread', threadVersion: 1, status: 'open',
  target: { projectId: 'project', kind: 'region', artboardId: 'artboard', rect: { x: 0, y: 0, width: 20, height: 20 } },
  changeScope: { kind: 'artboard', artboardId: 'artboard' },
  observed: { kind: 'artboard_geometry', contentRevision: 'sha256:' + 'a'.repeat(64), theme: 'light',
    viewport: { width: 100, height: 100 }, scenario: 'default', scroll: { x: 0, y: 0 } },
  messages: [{ id: 'message', author: 'human', body: 'First comment', createdAt: '2026-12-04T00:00:00Z' }],
  createdAt: '2026-12-04T00:00:00Z', updatedAt: '2026-12-04T00:00:00Z',
} satisfies Thread;

function Fixture() {
  const [phase, setPhase] = useState<'draft' | 'pending' | 'thread' | 'consumed'>('draft');
  const [message, setMessage] = useState('');
  const [submittedRevision, setSubmittedRevision] = useState<number>();
  const [submission, setSubmission] = useState<CommentSubmission>();
  const generation = useRef(0);
  const creations = useCommentSubmissions({ projectId: 'project', workingCopyId: 'working-copy' }, generation, {
    visible: true, canvasId: 'canvas', pageId: 'page', tool: 'comment', draftId: 'draft',
    threadId: phase === 'thread' ? thread.id : '',
  }, () => true, () => setPhase('thread'));
  const reply = useThreadReplyDrafts(client, 'working-copy', null, deletedIds).forThread('thread');

  return <>{phase === 'consumed' && <button type="button" onClick={() => { setMessage(''); setPhase('draft'); }}>New draft</button>}
    <CommentPopup sessionKey={phase === 'consumed' ? null : 'same-open-card'} kind={phase === 'thread' ? 'thread' : 'draft'}
    title="Comment card" width={350} portal={null}
    position={() => phase === 'thread' ? { x: 480, y: 230 } : { x: 260, y: 120 }}>
    {retainPosition => <>
      <header key={phase === 'thread' ? 'thread-header' : 'draft-header'} data-comment-drag-handle="">Comment</header>
      {phase === 'draft' ? <>
        <input aria-label="First comment" value={message} onChange={event => setMessage(event.target.value)} />
        <button type="button" onClick={() => {
          retainPosition();
          setSubmission(creations.beginSave('same-open-card', 'save', () => setPhase('consumed')));
          setPhase('pending');
        }}>Create</button>
      </> : <p>{message}</p>}
      {phase === 'pending' && <>
        <p role="status">Saving</p>
        <button type="button" onClick={() => { generation.current += 1; }}>Change tool</button>
        <button type="button" onClick={() => submission?.saved(thread)}>Acknowledge</button>
      </>}
      {phase === 'thread' && <>
        <input aria-label="Reply" value={reply.draft.text} readOnly={reply.draft.pending} onChange={event => reply.setText(event.target.value)} />
        {reply.draft.error && <p role="alert">{reply.draft.error}</p>}
        <button type="button" onClick={() => setSubmittedRevision(reply.begin()?.revision)}>Submit reply</button>
        {submittedRevision !== undefined && reply.draft.pending && <>
          <button type="button" onClick={() => reply.finish(submittedRevision, 'Rejected')}>Reject reply</button>
          <button type="button" onClick={() => reply.finish(submittedRevision)}>Acknowledge reply</button>
        </>}
      </>}
    </>}
  </CommentPopup></>;
}

const root = document.getElementById('fixture');
if (!root) throw new Error('Missing component fixture root');
createRoot(root).render(<Fixture />);
