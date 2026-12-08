import { browserUuid } from '../../shared/browser-uuid.js';
import { z } from "zod";
import { publicSecretInputSchema } from "../../contracts/external-account.js";

const linkRoutes = ["/invite", "/verify-email"];
const storageKey = (pathname: string) => `helpra-design:public-link:${pathname}`;
const markerKey = "helpraDesignPublicLink";
const savedLinkSchema = publicSecretInputSchema.extend({ id: z.uuid(), url: z.url() });
const markerSchema = z.object({ [markerKey]: z.uuid() });
const routeKeys = new WeakMap<URL, string>();
type SavedLink = z.infer<typeof savedLinkSchema>;
type Binding = { link: SavedLink; mode: "stored" | "marker" | "fragment"; cleared?: boolean };
const bindings = new WeakMap<URL, Binding>();
const cleanUrl = (route: URL) => route.origin + route.pathname + route.search;

function readSavedLink(pathname: string): SavedLink | undefined {
  try {
    const saved = sessionStorage.getItem(storageKey(pathname));
    return saved === null ? undefined : savedLinkSchema.safeParse(JSON.parse(saved)).data;
  } catch { return undefined; }
}

function writeSavedLink(pathname: string, link?: SavedLink): boolean {
  try {
    if (link) sessionStorage.setItem(storageKey(pathname), JSON.stringify(link));
    else sessionStorage.removeItem(storageKey(pathname));
    return true;
  } catch { return false; }
}

const currentMarker = () => markerSchema.safeParse(history.state).data?.[markerKey];

export function publicLinkRouteKey(route: URL): string {
  const existing = routeKeys.get(route);
  if (existing) return existing;
  const key = browserUuid();
  routeKeys.set(route, key);
  return key;
}

export function readPublicLinkEntry(route: URL): SavedLink | undefined {
  const binding = bindings.get(route);
  if (binding) return ownsPublicLinkEntry(route, binding.link) && savedPublicLinkEntry(route, binding.link) ? binding.link : undefined;
  if (route.hash && location.href === route.href) {
    const parsed = publicSecretInputSchema.safeParse({ secret: route.hash.slice(1) });
    return parsed.success ? { id: browserUuid(), secret: parsed.data.secret, url: cleanUrl(route) } : undefined;
  }
  if (route.hash || location.href !== cleanUrl(route)) return;
  const saved = readSavedLink(route.pathname);
  return saved?.url === location.href && saved.id === currentMarker() ? saved : undefined;
}

export function capturePublicLinkEntry(route: URL, link: SavedLink | undefined): void {
  if (bindings.has(route) || !route.hash || location.href !== route.href) return;
  try {
    const previous: unknown = history.state;
    const state = typeof previous === "object" && previous !== null ? { ...previous } : {};
    history.replaceState({ ...state, [markerKey]: link?.id }, "", route.pathname + route.search);
    if (link) {
      const stored = writeSavedLink(route.pathname, link);
      bindings.set(route, { link, mode: stored ? "stored" : "marker" });
    }
  } catch {
    // The original fragment still identifies this route when History is unavailable.
    if (link) bindings.set(route, { link, mode: "fragment" });
  }
}

export function ownsPublicLinkEntry(route: URL, link: SavedLink): boolean {
  const binding = bindings.get(route);
  if (binding?.cleared || cleanUrl(route) !== link.url) return false;
  if (binding?.mode === "fragment") return location.href === route.href && binding.link.id === link.id;
  return location.href === link.url && currentMarker() === link.id;
}

export function savedPublicLinkEntry(route: URL, link: SavedLink): boolean {
  const binding = bindings.get(route);
  if (binding?.cleared) return false;
  if (binding && binding.mode !== "stored") return binding.link.id === link.id;
  const saved = readSavedLink(route.pathname);
  return saved?.id === link.id && saved.url === link.url;
}

export function clearPublicLinkEntry(route: URL, link: SavedLink): void {
  const binding = bindings.get(route);
  if (binding?.link.id === link.id) binding.cleared = true;
  if (readSavedLink(route.pathname)?.id === link.id) writeSavedLink(route.pathname);
}

export function clearInactivePublicLinks(pathname: string): void {
  for (const path of linkRoutes) if (pathname !== path) writeSavedLink(path);
}
