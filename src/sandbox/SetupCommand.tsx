import { useEffect, useRef, useState } from "react";
import { Button } from "../ui/primitives.js";
import { useWorkbenchLanguage } from "../ui/workbenchI18n.js";
import "./setup-command.css";

const command = "npx @helpra/design";
const labels = {
  en: { copy: "Copy", copied: "Copied", error: "Select and copy the command manually." },
  ru: { copy: "Копировать", copied: "Скопировано", error: "Выделите и скопируйте команду вручную." },
};

function copySelection(code: HTMLElement | null): boolean {
  const selection = window.getSelection();
  if (!code || !selection) return false;
  const range = document.createRange();
  range.selectNodeContents(code);
  selection.removeAllRanges();
  selection.addRange(range);
  const copied = document.execCommand("copy");
  if (copied) selection.removeAllRanges();
  return copied;
}

export function SetupCommand() {
  const { language } = useWorkbenchLanguage();
  const copy = labels[language];
  const [status, setStatus] = useState<"idle" | "copied" | "error">("idle");
  const code = useRef<HTMLElement>(null);
  const reset = useRef<number>(undefined);
  const sequence = useRef(0);
  useEffect(() => () => {
    sequence.current += 1;
    window.clearTimeout(reset.current);
  }, []);

  async function copyCommand() {
    const request = ++sequence.current;
    window.clearTimeout(reset.current);
    setStatus("idle");
    try {
      await navigator.clipboard.writeText(command);
    } catch {
      if (request !== sequence.current || !code.current) return;
      if (!copySelection(code.current)) {
        setStatus("error");
        return;
      }
    }
    if (request !== sequence.current || !code.current) return;
    setStatus("copied");
    reset.current = window.setTimeout(() => {
      if (request === sequence.current) setStatus("idle");
    }, 2000);
  }

  return <>
    <div className="setup-command">
      <code ref={code}>{command}</code>
      <Button icon={status === "copied" ? "check" : "copy"} variant="ghost" onClick={copyCommand}>
        <span aria-live="polite">{status === "copied" ? copy.copied : copy.copy}</span>
      </Button>
    </div>
    {status === "error" && <p role="status">{copy.error}</p>}
  </>;
}
