import { useLayoutEffect, useRef, type RefObject, type TextareaHTMLAttributes } from "react";
import "./comment-textarea.css";

function fitContent(textarea: HTMLTextAreaElement) {
  const styles = getComputedStyle(textarea);
  const min = parseFloat(styles.minHeight);
  const max = parseFloat(styles.maxHeight);
  const border = parseFloat(styles.borderTopWidth) + parseFloat(styles.borderBottomWidth);
  const scrollTop = textarea.scrollTop;

  // Measure wrapped content independently of the current animated height.
  textarea.style.minHeight = "0";
  textarea.style.maxHeight = "0";
  const height = textarea.scrollHeight + border;
  textarea.style.removeProperty("min-height");
  textarea.style.removeProperty("max-height");
  textarea.style.height = `${Math.max(min, Math.min(max, height))}px`;
  textarea.scrollTop = scrollTop;
}

export function CommentTextarea({ ref, value, ...props }: Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, "className" | "rows" | "value"> & {
  ref?: RefObject<HTMLTextAreaElement | null>;
  value: string;
}) {
  const internalRef = useRef<HTMLTextAreaElement>(null);
  const inputRef = ref ?? internalRef;

  useLayoutEffect(() => {
    const textarea = inputRef.current;
    if (textarea) fitContent(textarea);
  }, [inputRef, value]);

  useLayoutEffect(() => {
    const textarea = inputRef.current;
    if (!textarea) return;
    let width = textarea.clientWidth;
    const observer = new ResizeObserver(() => {
      if (textarea.clientWidth === width) return;
      width = textarea.clientWidth;
      fitContent(textarea);
    });
    observer.observe(textarea);
    return () => observer.disconnect();
  }, [inputRef]);

  return <textarea {...props} ref={inputRef} value={value} rows={2} className="comment-textarea" />;
}
