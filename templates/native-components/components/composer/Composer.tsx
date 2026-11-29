import "../styles.css";
import { ArrowUp } from "lucide-react";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { cx } from "../class-names";

export interface ComposerProps {
  value?: string;
  defaultValue?: string;
  onChange?: (value: string) => void;
  onSend?: (value: string) => void;
  placeholder?: string;
  label?: string;
  sendLabel?: string;
  disabled?: boolean;
  compact?: boolean;
  tools?: ReactNode;
  className?: string;
}

export function Composer({ value, defaultValue = "", onChange, onSend, label, placeholder = "Напишите сообщение",
  sendLabel = "Отправить", disabled, compact, tools, className }: ComposerProps) {
  const input = useRef<HTMLTextAreaElement>(null);
  const [draft, setDraft] = useState(defaultValue);
  const text = value ?? draft;
  const canSend = !disabled && text.trim().length > 0;

  useLayoutEffect(() => {
    const field = input.current;
    if (!field) return;
    field.style.height = "auto";
    field.style.height = `${field.scrollHeight}px`;
  }, [text]);

  function send() {
    if (!canSend) return;
    onSend?.(text);
    if (value === undefined) setDraft("");
  }

  return (
    <form className={cx("helpra-composer", compact && "helpra-composer--compact", className)}
      onSubmit={event => { event.preventDefault(); send(); }}>
      <textarea ref={input} rows={1} className="helpra-composer__input" value={text}
        disabled={disabled} placeholder={placeholder} aria-label={label ?? placeholder}
        onChange={event => {
          if (value === undefined) setDraft(event.target.value);
          onChange?.(event.target.value);
        }}
        onKeyDown={event => {
          if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault();
            send();
          }
        }} />
      {tools}
      <button className="helpra-composer__send" type="submit" disabled={!canSend} aria-label={sendLabel}>
        <ArrowUp size={20} aria-hidden="true" />
      </button>
    </form>
  );
}
