import { localized } from "../localizedCopy.js";
import { useEffect, useState } from "react";
import { Button } from "../primitives.js";
import { errorMessage } from "../api.js";
import type { SystemBrowserSource } from "./systemBrowser.types.js";
import { SystemMarkdown } from "./SystemMarkdown.js";
import { useSystemVisibility } from "./useSystemVisibility.js";

export function SystemDocument({
  source,
  path,
  onFile,
  immediate = false,
}: {
  source: SystemBrowserSource;
  path: string;
  onFile: (path: string) => void;
  immediate?: boolean;
}) {
  const visibility = useSystemVisibility();
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<{ text?: string; error?: string }>({});
  useEffect(() => {
    if (!immediate && !visibility.visible) return;
    let cancelled = false;
    setState({});
    void source
      .file(path)
      .then((result) => {
        if (!cancelled && !source.signal.aborted)
          setState({
            text: result.text ?? "",
            error:
              result.text === undefined
                ? localized("Для этого файла доступно только скачивание.")
                : undefined,
          });
      })
      .catch((error: unknown) => {
        if (!cancelled && !source.signal.aborted)
          setState({ error: errorMessage(error) });
      });
    return () => {
      cancelled = true;
    };
  }, [source, path, immediate, visibility.visible, attempt]);
  return (
    <div className="system-source-document" ref={visibility.ref}>
      {state.error ? (
        <div className="system-document-error" role="alert">
          <p>{state.error}</p>
          <Button
            variant="ghost"
            onClick={() => setAttempt((value) => value + 1)}
          >
            {localized("Повторить чтение")}</Button>
        </div>
      ) : state.text !== undefined ? (
        /\.md$/i.test(path) ? (
          <SystemMarkdown
            source={source}
            path={path}
            text={state.text}
            onFile={onFile}
          />
        ) : (
          <pre className="system-file-text">{state.text}</pre>
        )
      ) : (
        <p className="system-document-placeholder">{localized("Загружаем документ…")}</p>
      )}
    </div>
  );
}
