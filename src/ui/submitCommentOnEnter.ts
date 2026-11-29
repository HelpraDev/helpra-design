import type { KeyboardEvent } from "react";

export function submitCommentOnEnter(event: KeyboardEvent<HTMLTextAreaElement>) {
  if (event.key !== "Enter" || event.shiftKey || event.defaultPrevented) return;
  // WebKit can report the IME confirmation key after composition has ended.
  if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;

  event.preventDefault();
  if (!event.repeat) event.currentTarget.form?.requestSubmit();
}
