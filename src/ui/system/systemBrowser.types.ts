import type {
  SystemBrowserCatalog,
  SystemBrowserPreview,
  SystemBrowserResult,
} from "../../contracts/system-browser.types.js";
import type { IconName } from "../primitives.js";

export interface SystemToken {
  name: string;
  value: unknown;
  usage?: string;
}

export interface SystemTokenGroup {
  key: string;
  label: string;
  icon: IconName;
  view: "tokens" | "typography";
  tokens: SystemToken[];
  data: unknown;
  note?: string;
  searchText: string;
  count: number;
}

export interface SystemSection {
  id: string;
  label: string;
  icon: IconName;
  kind:
    | "overview"
    | "tokens"
    | "screen-constants"
    | "typography"
    | "components"
    | "assets"
    | "files"
    | "document";
  category: "package" | "tokens" | "documents";
  count?: number;
  group?: SystemTokenGroup;
  path?: string;
  searchText: string;
}

export type SystemFileResponse = Extract<
  SystemBrowserResult["browser"],
  { kind: "file" }
>;

export interface SystemAssetGroup {
  name: string;
  paths: string[];
}

export interface SystemComponent {
  name: string;
  group: string;
  summary?: string;
  readme?: string;
  preview?: SystemBrowserPreview;
}

export interface SystemBrowserSource {
  catalog: SystemBrowserCatalog;
  systemDigest: string;
  contentRevision: string;
  signal: AbortSignal;
  file(path: string): Promise<SystemFileResponse>;
  blob(path: string): Promise<Blob>;
  image(path: string): Promise<string>;
  preview(
    preview: SystemBrowserPreview,
    theme: "light" | "dark",
  ): Promise<string>;
}
