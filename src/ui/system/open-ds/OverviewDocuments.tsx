import { DESIGN_SYSTEM_SKILL_PATH } from '../../../contracts/design-system-skill.js';
import { SKILL_TOPIC, resolveOpenDsLink } from './openDsLinks.js';
import { Button as UiButton } from "@helpra/ui/primitives";
import { publicSandbox } from "../../publicSandbox.js";
import { SlidingNavigation } from "./SlidingNavigation.js";
import { frontmatterEnd } from '../../../shared/markdown-frontmatter.js';
import { useCallback, useEffect, useMemo, useState } from "react";
import { dsDocSchema, dsDocSizeDetailsSchema, dsOverviewSchema } from "../../../contracts/design-system-lifecycle.js";
import { revisionSchema } from '../../../contracts/common.js';
import type { ReaderDocument } from '../../../contracts/system-reader.js';
import { ApiError } from '../../ApiError.js';
import { errorMessage, type DesignClient } from "../../api.js";
import { useWorkbenchLanguage } from "../../workbenchI18n.js";
import { SystemMarkdown } from "../SystemMarkdown.js";

const selectedDocSchema = dsDocSchema.extend({ contentRevision: revisionSchema });
const noDocuments: ReaderDocument[] = [];

export function useOverviewDocuments(client: DesignClient, systemId: string, revision: string,
  initial: ReaderDocument[] | undefined, active: string, requested: string | undefined, onConflict?: () => void) {
  const { language } = useWorkbenchLanguage();
  const locale = publicSandbox ? language : undefined;
  const [state, setState] = useState<{ docs: ReaderDocument[]; error?: string; systemId: string; revision?: string }>({
    docs: noDocuments, systemId,
  });
  useEffect(() => {
    if (initial) return;
    const controller = new AbortController();
    void client.requestJson(
      `/api/design-systems/${encodeURIComponent(systemId)}/docs`,
      { method: "GET", signal: controller.signal },
      dsOverviewSchema,
    ).then(({ docs }) => {
      if (!controller.signal.aborted) setState({ docs, systemId, revision });
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setState({ docs: [], error: errorMessage(error), systemId });
    });
    return () => controller.abort();
  }, [client, systemId, revision, locale, initial]);
  const docs = state.systemId === systemId && state.revision === revision ? state.docs : initial ?? noDocuments;
  const missingDocument = (target: string | undefined) => docs.find(doc => documentTarget(doc) === target && doc.markdown === undefined && !doc.unavailable);
  const selectedPath = initial && (missingDocument(requested) ?? missingDocument(active))?.docPath;
  useEffect(() => {
    if (!selectedPath) return;
    const controller = new AbortController();
    const query = new URLSearchParams({ docPath: selectedPath, revision });
    void client.requestJson(`/api/design-systems/${encodeURIComponent(systemId)}/docs?${query}`,
      { method: 'GET', signal: controller.signal }, selectedDocSchema).then(doc => {
      if (controller.signal.aborted) return;
      if (doc.contentRevision !== revision || doc.docPath !== selectedPath) { onConflict?.(); return; }
      setState({ docs: docs.map(item => item.docPath === selectedPath ? doc : item), systemId, revision });
    }).catch(error => {
      if (controller.signal.aborted) return;
      if (error instanceof ApiError && error.code === 'source_conflict') { onConflict?.(); return; }
      const exceededSize = error instanceof ApiError && error.code === 'resource_limit' &&
        dsDocSizeDetailsSchema.safeParse(error.details).data?.docPath === selectedPath;
      const unavailable = exceededSize ? 'too_large' : 'read_failed';
      setState({ docs: docs.map(doc => doc.docPath === selectedPath ? { ...doc, unavailable } : doc), systemId, revision });
    });
    return () => controller.abort();
  }, [client, systemId, revision, selectedPath, docs, onConflict]);
  const error = state.systemId === systemId ? state.error : undefined;
  const ready = Boolean(initial || (state.systemId === systemId && (state.revision === revision || error)));
  return { docs, error, ready };
}

export const overviewId = "sec-overview";

export function documentTarget(doc: ReaderDocument): string {
  return doc.docPath === DESIGN_SYSTEM_SKILL_PATH ? SKILL_TOPIC : doc.isDefaultOverview ? overviewId : `doc-${encodeURIComponent(doc.docPath)}`;
}

export function documentBody(doc: ReaderDocument, { preserveTitle = false } = {}): string {
  const markdown = doc.markdown ?? '';
  const lines = markdown.split(/\r?\n/);
  const bodyStart = frontmatterEnd(lines);
  if (preserveTitle) return bodyStart ? lines.slice(bodyStart).join('\n') : markdown;
  const first = lines.findIndex((line, index) => index >= bodyStart && line.trim());
  const title = doc.headings?.find(heading => heading.level === 1) ?? doc.headings?.[0];
  return lines.slice(title && title.line === first + 1 ? first + 1 : bodyStart).join("\n");
}

export function useOverviewLinks(docs: ReaderDocument[], onNavigate: (id: string) => void) {
  const targets = useMemo(() => new Map(docs.flatMap(doc => {
    const target = documentTarget(doc);
    const entries = [[doc.docPath, target], [target, target]] as [string, string][];
    if (doc.docPath === 'rules/owner-canon.md') entries.push(['doc-owner-canon', target]);
    return entries;
  })), [docs]);
  return useMemo(() => ({
    resolve: (href: string, source: string) => resolveOpenDsLink(href, source, targets),
    navigate: onNavigate,
  }), [targets, onNavigate]);
}

type OverviewLinks = ReturnType<typeof useOverviewLinks>;
function OverviewMarkdown({ doc, text, links }: { doc: ReaderDocument; text: string; links: OverviewLinks }) {
  const resolve = useCallback((href: string) => links.resolve(href, doc.docPath), [links, doc.docPath]);
  return <SystemMarkdown path={doc.docPath} text={text}
    topicLink={resolve} onTopic={links.navigate} hideDividers />;
}

function DocumentUnavailable({ reason }: { reason: NonNullable<ReaderDocument['unavailable']> }) {
  const { t } = useWorkbenchLanguage();
  return <p className="system-muted" role="alert">{t(reason === 'too_large' ? 'dsDocumentTooLarge' : 'dsDocumentLoadError')}</p>;
}

export function OverviewDocument({ doc, links, showFilename = true }: {
  doc: ReaderDocument; links: OverviewLinks; showFilename?: boolean;
}) {
  const { t } = useWorkbenchLanguage();
  const inOverview = doc.docPath !== DESIGN_SYSTEM_SKILL_PATH;
  return <article className="ds-doc-card" id={documentTarget(doc)} data-overview-document={inOverview ? "" : undefined}>
    <header className="ds-doc-card__header">
      <h3 className="ds-doc-card__title">{doc.title}</h3>
      {showFilename && <code className="ds-doc-card__filename" data-tooltip={doc.docPath}>{doc.docPath}</code>}
    </header>
    <div className="ds-doc-card__body">
      {doc.unavailable ? <DocumentUnavailable reason={doc.unavailable} />
        : doc.markdown === undefined ? <p className="system-muted">{t("loadingShort")}</p>
        : <OverviewMarkdown doc={doc} text={documentBody(doc)} links={links} />}
    </div>
  </article>;
}

export function OverviewDocuments({ docs, error, name, helpra, links }: {
  docs: ReaderDocument[];
  error?: string;
  name: string;
  helpra: boolean;
  links: OverviewLinks;
}) {
  const { t } = useWorkbenchLanguage();
  const readme = docs.find(doc => doc.isDefaultOverview);

  return (
    <>
      <section id={overviewId} className="ds-section-card ds-hero-card" data-overview-document="">
        {helpra ? <HelpraBanner /> : <div className="ds-hero-banner ds-hero-banner--custom"><h1>{name}</h1></div>}
        <div className="ds-hero-body">
          <h2 className="ds-section-title">{t("dsTopicOverview")}</h2>
          {error ? <p role="alert" className="ds-prose">{error}</p> : null}
          {readme?.unavailable && <DocumentUnavailable reason={readme.unavailable} />}
          {readme?.markdown !== undefined ? <OverviewMarkdown doc={readme} text={documentBody(readme, { preserveTitle: true })} links={links} /> : null}
        </div>
      </section>
      {docs.filter(doc => !doc.isDefaultOverview).map(doc => (
        <OverviewDocument key={doc.docPath} doc={doc} links={links} />
      ))}
    </>
  );
}

function HelpraBanner() {
  const { t } = useWorkbenchLanguage();
  return (
        <div className="ds-hero-banner" data-theme="light">
          <div className="ds-hero-banner__copy">
            <h1 className="ds-hero-wordmark">Helpra</h1>
            <p className="ds-hero-tagline">{t("dsHeroTagline")}</p>
          </div>
          <div className="ds-hero-preview" aria-hidden="true">
            <div className="ds-hero-preview__rail">
              <span />
              <span />
              <span />
              <span />
              <span />
            </div>
            <div className="ds-hero-preview__canvas">
              <div className="ds-hero-preview__cards">
                <div className="ds-hero-preview__card" />
                <div className="ds-hero-preview__card" />
              </div>
              <div className="ds-hero-preview__strip" />
              <div className="ds-hero-preview__composer" data-theme="dark">
                <span className="ds-hero-preview__send" />
              </div>
            </div>
          </div>
        </div>
  );
}

export function OverviewDocsRail({ docs, active, visible, onNavigate }: {
  docs: ReaderDocument[];
  active: string;
  visible: boolean;
  onNavigate: (target: string) => void;
}) {
  const { t } = useWorkbenchLanguage();
  if (docs.length === 0) return null;
  return (
    <SlidingNavigation label={t("dsOverviewToc")} overview visible={visible}>
      {docs.map(doc => {
        const target = documentTarget(doc);
        return (
          <UiButton variant="ghost" size="sm"
            key={doc.docPath}
            type="button"
            className="ds-nav__item"
            data-document-target={target}
            aria-current={target === active ? "location" : undefined}
            onClick={() => onNavigate(target)}
          >
            <span className="ds-nav__label" data-tooltip={doc.isDefaultOverview ? undefined : doc.title}>{doc.isDefaultOverview ? t("dsTopicOverview") : doc.title}</span>
          </UiButton>
        );
      })}
    </SlidingNavigation>
  );
}
