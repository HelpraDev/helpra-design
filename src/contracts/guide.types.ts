export interface GuideIdentity { version: string; sha256: string }
export interface GuideSection { id: string; path: string; text: string }
export interface GuideBundle { identity: GuideIdentity; text: string; sections?: GuideSection[] }
export interface GuideContent { uri: string; mimeType: 'text/markdown'; guide: GuideIdentity; text: string; view: 'compact' | 'index' | 'section' | 'full'; section?: string }
