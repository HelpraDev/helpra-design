export interface DesignAgentTarget {
  id: string;
  name: string;
  kind: 'bot' | 'session' | 'worker' | 'webhook';
  isActiveDefault?: boolean;
}

export interface AgentCommentDispatchPayload {
  schemaVersion: 1;
  dispatchId: string;
  host: 'orca' | 'desktop' | 'local-cli' | 'remote-webhook';
  targetAgentId: string;
  project: { projectId: string; workingCopyId: string; name: string; contentRevision: string };
  artboard: {
    canvasId: string; pageId: string; artboardId: string; name: string;
    viewport: { width: number; height: number }; theme: string; isEmptySketch: boolean; isReference: boolean;
  };
  comment: {
    threadId: string; threadVersion: number; text: string; anchor: Record<string, unknown>;
    hasPencilDrawing: boolean; drawingGeometry?: unknown; drawingAttachmentId?: string; screenshotPngBase64?: string; screenshotResourceUri?: string;
    attachments?: readonly {
      attachmentId: string; fileName: string; mimeType: 'image/png' | 'image/jpeg' | 'image/webp';
      width?: number; height?: number; url: string; resourceUri: string; dataBase64?: string;
    }[];
  };
  deepLink: string;
  canvasTask?: { screens: { artboardId: string; pageId: string; canvasId: string; name: string }[] };
  commentPool?: AgentCommentPool;
}

export interface AgentCommentPool {
  canvasId: string;
  artboards: {
    artboard: AgentCommentDispatchPayload['artboard'];
    threads: AgentPoolThread[];
  }[];
}

export interface AgentPoolReply extends Pick<AgentCommentDispatchPayload['comment'], 'text' | 'attachments'> {
  messageId: string;
}

export interface AgentPoolThread extends Omit<AgentCommentDispatchPayload['comment'], 'text'> {
  messageId?: string;
  text?: string;
  replies?: AgentPoolReply[];
  deepLink: string;
  observedRevision: string;
  viewport: { width: number; height: number };
  scroll: { x: number; y: number };
}

export type EmbedContextMenuKind = 'empty_canvas' | 'artboard' | 'nav_page' | 'nav_canvas'
  | 'home_item' | 'region_or_element' | 'comment_thread' | 'approval_row' | 'design_system_item' | 'text_input';

export interface HelpraDesignHostContext {
  host: 'orca' | 'desktop';
  authMode: 'trusted-local';
  theme: string;
  locale: 'ru' | 'en';
  activeAgent: DesignAgentTarget | null;
  availableAgents: readonly DesignAgentTarget[];
  initialView?: 'projects_and_ds' | 'project' | 'design_systems';
  initialTarget?: { workingCopyId?: string; systemId?: string; canvasId?: string; pageId?: string; artboardId?: string };
  capabilities: { sendToAgent: boolean; nativeContextMenu: boolean; revealInFolder: boolean; fullscreenToggle: boolean };
}

export interface HelpraDesignHostBridge {
  getContext(): Promise<HelpraDesignHostContext>;
  onContextChanged(listener: (patch: Partial<HelpraDesignHostContext>) => void): () => void;
  sendToAgent(payload: AgentCommentDispatchPayload): Promise<{ delivered: boolean; messageId?: string; error?: string }>;
  titleChanged?(state: { title: string; subtitle?: string; workingCopyId?: string; systemId?: string }): void;
  selectionChanged?(state: {
    canvasId?: string; pageId?: string; artboardIds: readonly string[];
    nodeId?: string; instanceId?: string; isReference?: boolean;
  }): void;
  openExternal?(url: string): Promise<void>;
  contextMenu?(event: { kind: EmbedContextMenuKind; x: number; y: number; targetId?: string; selection?: unknown }): void;
  revealInFolder?(relativePath: string): Promise<void>;
  setFullscreen?(enabled: boolean): Promise<void>;
}

declare global {
  interface Window { helpraDesignHost?: HelpraDesignHostBridge }
}
