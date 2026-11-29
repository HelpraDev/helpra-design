import { useEffect, useRef, useState } from "react";

export function useSystemVisibility<T extends HTMLElement = HTMLDivElement>(
  once = true,
) {
  const ref = useRef<T>(null);
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const observer = new IntersectionObserver(
      (entries) => {
        const intersects = entries.some((entry) => entry.isIntersecting);
        setVisible(intersects);
        if (intersects && once) observer.disconnect();
      },
      { rootMargin: "100px" },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [once]);
  return { ref, visible };
}
