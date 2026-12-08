import { Input } from "@helpra/ui/primitives";
import { useLayoutEffect, useRef, useState } from "react";

export function InlineNameInput({ name, label, maxLength, className = "inline-name-input", onFinish, onEmpty }: {
  name: string;
  label: string;
  maxLength?: number;
  className?: string;
  onFinish: (name?: string, restoreFocus?: boolean) => void;
  onEmpty?: () => void;
}) {
  const [value, setValue] = useState(name);
  const input = useRef<HTMLInputElement>(null);
  const finished = useRef(false);
  useLayoutEffect(() => {
    input.current?.focus({ preventScroll: true });
    input.current?.select();
  }, []);

  function finish(save: boolean, restoreFocus: boolean) {
    if (finished.current) return;
    finished.current = true;
    const next = value.trim();
    onFinish(save && next && next !== name ? next : undefined, restoreFocus);
    if (save && !next) onEmpty?.();
  }

  return (
    <Input
      containerClassName="design-inline-field"
      ref={input}
      type="text"
      className={className}
      aria-label={label}
      value={value}
      maxLength={maxLength}
      onChange={event => setValue(event.target.value)}
      onBlur={event => {
        const element = event.currentTarget;
        if (event.relatedTarget instanceof Element) finish(true, false);
        else queueMicrotask(() => {
          if (element.isConnected && document.hasFocus() && document.activeElement !== element) finish(true, false);
        });
      }}
      onKeyDown={event => {
        event.stopPropagation();
        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
        if (event.key === "Enter" || event.key === "Escape") {
          event.preventDefault();
          finish(event.key === "Enter", true);
        }
      }}
    />
  );
}
