import { Textarea, type TextareaProps } from "@helpra/ui/primitives";
import type { Ref } from "react";
import "./comment-textarea.css";

export function CommentTextarea({ ref, sizing, ...props }: Omit<TextareaProps, "className" | "rows" | "value"> & {
  ref?: Ref<HTMLTextAreaElement>;
  value: string;
  sizing?: "draft" | "reply";
}) {
  // Use intrinsic sizing for drafts when available so focus and the first edit
  // do not run the primitive's synchronous scroll-height measurement.
  const intrinsic = sizing === "draft" && CSS.supports("field-sizing", "content");
  return <Textarea {...props} ref={ref} autoGrow={!intrinsic} minRows={sizing === "reply" ? 1 : 2}
    className="comment-textarea" data-sizing={sizing} />;
}
