import { publicSandbox } from "../../publicSandbox.js";
import { SlidingNavigation } from "./SlidingNavigation.js";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  dsOverviewSchema,
  type DesignSystemDocument,
} from "../../../contracts/design-system-lifecycle.js";
import { errorMessage, type DesignClient } from "../../api.js";
import { useWorkbenchLanguage } from "../../workbenchI18n.js";
import { SystemMarkdown } from "../SystemMarkdown.js";

export function useOverviewDocuments(client: DesignClient, systemId: string, revision: string) {
  const { language } = useWorkbenchLanguage();
  const locale = publicSandbox ? language : undefined;
  const [state, setState] = useState<{ docs: DesignSystemDocument[]; error?: string; systemId: string }>({
    docs: [], systemId,
  });
  useEffect(() => {
    const controller = new AbortController();
    void client.requestJson(
      `/api/design-systems/${encodeURIComponent(systemId)}/docs`,
      { method: "GET", signal: controller.signal },
      dsOverviewSchema,
    ).then(({ docs }) => {
      if (!controller.signal.aborted) setState({ docs, systemId });
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setState({ docs: [], error: errorMessage(error), systemId });
    });
    return () => controller.abort();
  }, [client, systemId, revision, locale]);
  return state.systemId === systemId ? state : { docs: [], error: undefined };
}

export const overviewId = "sec-overview";

export function documentTarget(doc: DesignSystemDocument): string {
  return doc.isDefaultOverview ? overviewId : `doc-${encodeURIComponent(doc.docPath)}`;
}

function documentBody(doc: DesignSystemDocument): string {
  const lines = doc.markdown.split(/\r?\n/);
  const first = lines.findIndex(line => line.trim());
  const title = doc.headings.find(heading => heading.level === 1) ?? doc.headings[0];
  if (title && title.line === first + 1) return lines.slice(first + 1).join("\n");
  return doc.markdown;
}

export function OverviewDocuments({ docs, error, name, helpra, onNavigate }: {
  docs: DesignSystemDocument[];
  error?: string;
  name: string;
  helpra: boolean;
  onNavigate: (target: string) => void;
}) {
  const { t } = useWorkbenchLanguage();
  const paths = useMemo(() => new Set(docs.map(doc => doc.docPath)), [docs]);
  const readme = docs.find(doc => doc.isDefaultOverview);
  const follow = useCallback((path: string) => {
    const doc = docs.find(doc => doc.docPath === path);
    if (doc) onNavigate(documentTarget(doc));
  }, [docs, onNavigate]);

  return (
    <>
      <section id={overviewId} className="ds-section-card ds-hero-card" data-overview-document="">
        {helpra ? <HelpraBanner /> : <div className="ds-hero-banner ds-hero-banner--custom"><h1>{name}</h1></div>}
        <div className="ds-hero-body">
          <h2 className="ds-section-title">{t("dsTopicOverview")}</h2>
          {error ? <p role="alert" className="ds-prose">{error}</p> : null}
          {readme ? <SystemMarkdown path={readme.docPath} text={readme.markdown} documentPaths={paths} onFile={follow} hideDividers /> : null}
        </div>
      </section>
      {docs.filter(doc => !doc.isDefaultOverview).map(doc => (
        <article className="ds-doc-card" id={documentTarget(doc)} key={doc.docPath} data-overview-document="">
          <header className="ds-doc-card__header">
            <h3 className="ds-doc-card__title">{doc.title}</h3>
            <code className="ds-doc-card__filename" data-tooltip={doc.docPath}>{doc.docPath}</code>
          </header>
          <div className="ds-doc-card__body">
            <SystemMarkdown path={doc.docPath} text={documentBody(doc)} documentPaths={paths} onFile={follow} hideDividers />
          </div>
        </article>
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
  docs: DesignSystemDocument[];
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
          <button
            key={doc.docPath}
            type="button"
            className="ds-nav__item"
            data-document-target={target}
            aria-current={target === active ? "location" : undefined}
            onClick={() => onNavigate(target)}
          >
            <span className="ds-nav__label" data-tooltip={doc.isDefaultOverview ? undefined : doc.title}>{doc.isDefaultOverview ? t("dsTopicOverview") : doc.title}</span>
          </button>
        );
      })}
    </SlidingNavigation>
  );
}
