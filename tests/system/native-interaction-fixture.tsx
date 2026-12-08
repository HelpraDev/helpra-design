import { Suspense, use, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { AppShell, Modal, PanelResizeHandle } from '../../templates/native-components/components/index';

function EditorExample() {
  const [open, setOpen] = useState(false);
  return <>
    <button onClick={() => setOpen(true)}>Open editor</button>
    <Modal heading="Editor" open={open} onClose={() => setOpen(false)}>
      <div role="textbox" aria-label="Bare editor" ref={node => { node?.setAttribute('contenteditable', ''); }} />
      <div contentEditable tabIndex={-1} aria-label="Programmatic editor" />
      <div contentEditable="false">Read only</div>
      <div role="textbox" aria-label="Rich editor" contentEditable />
      <div role="textbox" aria-label="Plain editor" contentEditable="plaintext-only" />
      <div role="textbox" aria-label="Empty tabindex editor" contentEditable="plaintext-only"
        ref={node => { node?.setAttribute('tabindex', ''); }} />
      <textarea aria-label="Code" onKeyDown={event => {
        if (event.key !== 'Tab' || event.shiftKey) return;
        event.preventDefault();
        const field = event.currentTarget;
        field.setRangeText('  ', field.selectionStart, field.selectionEnd, 'end');
      }} />
      <button>Before editors</button>
      <div role="textbox" aria-label="Outer editor" contentEditable suppressContentEditableWarning>
        Article <span contentEditable>Implicit nested text</span>
      </div>
      <button>After editor</button>
      <div role="textbox" aria-label="Second editor" contentEditable suppressContentEditableWarning>
        Notes <span role="textbox" aria-label="Nested editor" contentEditable tabIndex={0}>Explicit tab stop</span>
      </div>
    </Modal>
  </>;
}

const pendingContent = new Promise<null>(() => {});

function PendingContent() {
  return use(pendingContent);
}

function SuspendedDialog() {
  const [attempt, setAttempt] = useState<'closed' | 'pending' | 'ready'>('closed');
  return <>
    <button onClick={() => setAttempt('pending')}>Open pending dialog</button>
    <button onClick={() => setAttempt('ready')}>Open ready dialog</button>
    <Suspense fallback={<>
      <p role="status">Waiting for dialog</p>
      <button onClick={() => setAttempt('closed')}>Cancel loading</button>
      <button onClick={() => setAttempt('ready')}>Resume dialog</button>
    </>}>
      <Modal heading="Document" open={attempt !== 'closed'} onClose={() => setAttempt('closed')}>
        {attempt === 'pending' && <PendingContent />}
        <input autoFocus aria-label="Document name" />
        <button onClick={() => setAttempt('pending')}>Suspend dialog</button>
      </Modal>
    </Suspense>
  </>;
}

function Dialogs({ autoFocusInner, programmaticFocus }: { autoFocusInner: boolean; programmaticFocus: boolean }) {
  const [tabOrder, setTabOrder] = useState(false);
  const [outer, setOuter] = useState(false);
  const [inner, setInner] = useState(false);
  return <>
    <EditorExample />
    <SuspendedDialog />
    <button onClick={() => setTabOrder(true)}>Open tab order</button>
    <Modal heading="Tab order" open={tabOrder} onClose={() => setTabOrder(false)}>
      <button>visible-first</button>
      <div aria-hidden="true"><button>excluded</button></div>
      <button>visible-second</button>
    </Modal>
    <button onClick={() => setOuter(true)}>Open outer</button>
    <button onClick={() => { setOuter(true); setInner(true); }}>Open both</button>
    <Modal heading="Outer" open={outer} onClose={() => setOuter(false)}>
      <button onClick={() => setInner(true)}>Open inner</button>
      <button hidden>Hidden</button>
      <div style={{ display: 'none' }}><button>Hidden parent</button></div>
      <button style={{ visibility: 'hidden' }}>Invisible</button>
      <Modal heading="Inner" open={inner} onClose={() => setInner(false)}>
        {programmaticFocus && <button tabIndex={1}>First tab stop</button>}
        <input aria-label="Inner field" autoFocus={autoFocusInner} tabIndex={programmaticFocus ? -1 : undefined} />
        <button>Inner action</button>
        {programmaticFocus && <button tabIndex={2}>Last in DOM</button>}
      </Modal>
    </Modal>
    <button>Background</button>
  </>;
}

function Shell() {
  const [active, setActive] = useState('chat');
  return <AppShell activeItemId={active} eyebrow="Project" title={active} profileName="Author" profileCaption="Profile"
    onNavItemSelect={setActive} navSections={[{ label: 'Sections', items: [
      { id: 'chat', label: 'Chats', icon: 'chats' }, { id: 'launch', label: 'Launch', icon: 'launch' },
    ] }]}>
    <button>Background</button>
  </AppShell>;
}

const fixture = document.body.dataset.fixture;
const programmaticFocus = fixture === 'programmatic-dialogs';
createRoot(document.body).render(fixture === 'resize-handles' ? <>
  <PanelResizeHandle label="Vertical resize" orientation="vertical" min={100} max={300} value={200} resizeProps={{ style: { height: 120 } }} />
  <PanelResizeHandle label="Horizontal resize" orientation="horizontal" min={100} max={300} value={200} resizeProps={{}} />
</> : fixture === 'shell' ? <Shell/> :
  <Dialogs autoFocusInner={fixture === 'autofocus-dialogs' || programmaticFocus} programmaticFocus={programmaticFocus} />);
