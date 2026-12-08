import { Disclosure } from "@helpra/ui/primitives";
import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import type { ResolvedList } from "./commentState.js";
import { Badge, Button, Icon, Notice } from "./primitives.js";
import { useWorkbenchLanguage } from "./workbenchI18n.js";

export function ResolvedDiscussions({ count, selectedId, list, onMore, sectionRef, toggleRef, children }: {
  count: number;
  selectedId: string;
  list?: ResolvedList;
  onMore: (more?: boolean) => Promise<void>;
  sectionRef?: RefObject<HTMLElement | null>;
  toggleRef?: RefObject<HTMLButtonElement | null>;
  children: ReactNode;
}) {
  const { t } = useWorkbenchLanguage();
  const contentId = useId();
  const [open, setOpen] = useState(Boolean(selectedId));
  const pagingWasShown = useRef(false);
  const canPage = Boolean(list?.hasMore || list?.error);
  const loading = Boolean(list && (list.loading || (!list.loaded && !list.error)));
  const pagingDisabled = !canPage || Boolean(list?.paging) || (loading && Boolean(list?.error));
  const showPaging = canPage || (loading && pagingWasShown.current);
  useEffect(() => {
    if (selectedId) setOpen(true);
  }, [selectedId]);
  useEffect(() => {
    if (open && list && !list.loaded && !list.loading && !list.error) void onMore();
  }, [open, list, onMore]);
  useLayoutEffect(() => {
    pagingWasShown.current = showPaging;
  }, [showPaging]);

  return (
    <section ref={sectionRef} className="resolved-discussions">
      <Button ref={toggleRef} variant="ghost" className="resolved-discussions-toggle" type="button"
        aria-expanded={open} aria-controls={contentId} onClick={() => setOpen(value => !value)}>
        <Icon name="arrow" size={16} />
        <span>{t("resolvedDiscussions")}</span>
        <Badge>{count}</Badge>
      </Button>
      <Disclosure open={open} lazy id={contentId} inert={!open} aria-busy={loading || undefined}>
        <div className="resolved-discussions-body">
          {children}
          {loading && <p className="discussions-empty" role="status">{t("loadingShort")}</p>}
          {list?.error && !loading && <Notice error>{list.error}</Notice>}
          {showPaging && (
            <Button variant="ghost" aria-busy={loading || undefined} aria-disabled={pagingDisabled || undefined}
              onClick={() => { if (!pagingDisabled) void onMore(!list?.error); }}>
              {t(list?.error ? "retry" : "showMore")}
            </Button>
          )}
        </div>
      </Disclosure>
    </section>
  );
}
