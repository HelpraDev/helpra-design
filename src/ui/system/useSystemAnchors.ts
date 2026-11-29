import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { SystemSection } from "./systemBrowser.types.js";

const minimumDocumentWidthInEm = 42;

export function useSystemAnchors(sections: SystemSection[]) {
  const container = useRef<HTMLDivElement>(null);
  const reader = useRef<HTMLDivElement>(null);
  const [wide, setWide] = useState(true);
  const [active, setActive] = useState(sections[0]?.id ?? "");
  function navigate(id: string) {
    const root = reader.current;
    const element = document.getElementById(id);
    if (!root || !element || !root.contains(element)) return;
    const padding = parseFloat(getComputedStyle(root).scrollPaddingTop) || 0;
    root.scrollTo({
      top:
        root.scrollTop +
        element.getBoundingClientRect().top -
        root.getBoundingClientRect().top -
        padding,
    });
    element.focus({ preventScroll: true });
    history.replaceState(
      null,
      "",
      `${location.pathname}${location.search}#${encodeURIComponent(id)}`,
    );
    setActive(id);
  }
  useLayoutEffect(() => {
    const element = container.current;
    if (!element) return;
    const update = () => {
      const style = getComputedStyle(element);
      const navigationWidth = parseFloat(
        style.getPropertyValue("--system-navigation-width"),
      );
      setWide(
        element.clientWidth >=
          navigationWidth +
            minimumDocumentWidthInEm * parseFloat(style.fontSize),
      );
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    const root = reader.current;
    if (!root) return;
    const elements = [
      ...root.querySelectorAll<HTMLElement>("[data-system-section]"),
    ];
    function update() {
      if (!root) return;
      const threshold =
        root.getBoundingClientRect().top + root.clientHeight * 0.15;
      const current =
        elements.findLast(
          (element) => element.getBoundingClientRect().top <= threshold,
        ) ?? elements[0];
      if (current?.dataset.systemSection)
        setActive(current.dataset.systemSection);
    }
    const observer = new IntersectionObserver(update, {
      root,
      rootMargin: "-10% 0px -75% 0px",
    });
    elements.forEach((element) => observer.observe(element));
    update();
    return () => observer.disconnect();
  }, [sections]);
  useEffect(() => {
    let id = "";
    try {
      id = decodeURIComponent(location.hash.slice(1));
    } catch {
      return;
    }
    if (sections.some((section) => section.id === id)) navigate(id);
  }, []);
  return { container, reader, wide, active, navigate };
}
