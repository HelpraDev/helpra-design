import { defaultTreeAdapter, parse, type DefaultTreeAdapterTypes } from 'parse5';

export type WorkspaceProject = 'Business' | 'Works' | 'Workshop';
type Element = DefaultTreeAdapterTypes.Element;
type Parent = DefaultTreeAdapterTypes.ParentNode;
const previewCompactWidth = 700;

export interface SourceElement {
  start: number;
  openEnd: number;
  closeStart: number;
  end: number;
}

interface ShellElements {
  family: 'business-cabinet' | 'business-motion-scene' | 'works-window' | 'works-desktop-preview';
  shell: Element;
  navigation: Element;
  content: Element;
}

export interface WorkspaceShell {
  family: ShellElements['family'];
  shell: SourceElement;
  navigation: SourceElement;
  content: SourceElement;
}

function attr(element: Element, name: string): string | undefined {
  return element.attrs.find(attribute => attribute.name === name)?.value;
}

function hasClass(element: Element | undefined, name: string): boolean {
  return element !== undefined && (attr(element, 'class') ?? '').split(/[\t\n\f\r ]+/u).includes(name);
}

function children(parent: Parent): Element[] {
  return parent.childNodes.filter(defaultTreeAdapter.isElementNode);
}

function business(shell: Element): ShellElements | undefined {
  if (shell.tagName !== 'div') return;
  if (hasClass(shell, 'helpra-shell')) {
    const siblings = children(shell);
    const index = siblings.findIndex(element => element.tagName === 'aside' && hasClass(element, 'helpra-sidebar'));
    const navigation = siblings[index];
    const next = siblings[index + 1];
    const content = hasClass(next, 'helpra-panel-resizer') ? siblings[index + 2] : next;
    if (navigation && content?.tagName === 'main' && hasClass(content, 'helpra-stage')) {
      return { family: 'business-cabinet', shell, navigation, content };
    }
  }
  if (hasClass(shell, 'mo-cabinet')) {
    const [navigation, content] = children(shell);
    if (navigation?.tagName === 'aside' && hasClass(navigation, 'mo-sidebar')
        && content?.tagName === 'section' && hasClass(content, 'mo-window')) {
      return { family: 'business-motion-scene', shell, navigation, content };
    }
  }
}

function works(shell: Element, width: number): ShellElements | undefined {
  if (shell.tagName !== 'div') return;
  const nativeWindow = shell.parentNode?.nodeName === 'body';
  // The landing page contains a miniature copy of a Works window. Its narrow variant hides the sidebar.
  const desktopPreview = width > previewCompactWidth && hasClass(shell, 'lp-appin') && attr(shell, 'inert') !== undefined;
  if (!nativeWindow && !desktopPreview) return;
  const siblings = children(shell);
  const index = siblings.findIndex(element => element.tagName === 'nav' && attr(element, 'id') === 'sidebar');
  const navigation = siblings[index];
  const content = siblings[index + 1];
  if (!navigation || !content) return;
  if (nativeWindow && content.tagName === 'main'
      && siblings.slice(index + 2).some(element => hasClass(element, 'hc-wc') || hasClass(element, 'hc-tl'))) {
    return { family: 'works-window', shell, navigation, content };
  }
  if (desktopPreview && hasClass(navigation, 'lp-d')
      && content.tagName === 'div' && children(content)[0]?.tagName === 'header') {
    return { family: 'works-desktop-preview', shell, navigation, content };
  }
}

function location(element: Element): SourceElement {
  const source = element.sourceCodeLocation;
  if (!source?.startTag || !source.endTag) throw new Error(`Cannot locate both tags of workspace <${element.tagName}>`);
  return { start: source.startOffset, openEnd: source.startTag.endOffset, closeStart: source.endTag.startOffset, end: source.endOffset };
}

export function findWorkspaceShell(project: WorkspaceProject, width: number, html: string): WorkspaceShell | undefined {
  if (project === 'Workshop') return;
  const inspect = project === 'Business' ? business : (element: Element) => works(element, width);
  let match: ShellElements | undefined;
  function visit(parent: Parent): void {
    for (const element of children(parent)) {
      const candidate = inspect(element);
      if (candidate) {
        if (match) throw new Error(`More than one workspace shell: ${match.family}, ${candidate.family}`);
        match = candidate;
      }
      visit(element);
    }
  }
  visit(parse(html, { sourceCodeLocationInfo: true }));
  if (match) return {
    family: match.family,
    shell: location(match.shell), navigation: location(match.navigation), content: location(match.content),
  };
}
