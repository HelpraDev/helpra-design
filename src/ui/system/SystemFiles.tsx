import { Button as UiButton } from "@helpra/ui/primitives";
import { localized } from "../localizedCopy.js";
import { useEffect, useState } from "react";
import { Button, Dialog, Icon } from "../primitives.js";
import { errorMessage } from "../api.js";
import type { SystemBrowserSource } from "./systemBrowser.types.js";
import { fileSize } from "./systemCatalog.js";
import { SystemDocument } from "./SystemDocument.js";

export function SystemFiles({
  source,
  query,
  onFile,
}: {
  source: SystemBrowserSource;
  query: string;
  onFile: (path: string) => void;
}) {
  const files = source.catalog.files.filter(
    (file) =>
      !query ||
      localized("файлы %1 %2", file.path, file.mimeType).toLowerCase().includes(query),
  );
  return (
    <ul className="system-file-list">
      {files.map((file) => (
        <li key={file.path}>
          <UiButton variant="ghost" size="sm" type="button" onClick={() => onFile(file.path)}>
            <Icon name="file" />
            <code>{file.path.replace(/^design-system\//, "")}</code>
            <span>{fileSize(file.size)}</span>
          </UiButton>
        </li>
      ))}
    </ul>
  );
}

export function SystemFileDialog({
  source,
  path,
  onFile,
  onClose,
}: {
  source: SystemBrowserSource;
  path: string;
  onFile: (path: string) => void;
  onClose: () => void;
}) {
  const file = source.catalog.files.find((file) => file.path === path);
  const [image, setImage] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let cancelled = false;
    setImage("");
    setError("");
    if (file?.mimeType.startsWith("image/"))
      void source
        .image(path)
        .then((url) => {
          if (!cancelled && !source.signal.aborted) setImage(url);
        })
        .catch((error: unknown) => {
          if (!cancelled && !source.signal.aborted)
            setError(errorMessage(error));
        });
    return () => {
      cancelled = true;
    };
  }, [source, path, file?.mimeType]);
  async function download() {
    setBusy(true);
    setError("");
    try {
      const blob = await source.blob(path);
      source.signal.throwIfAborted();
      const url = URL.createObjectURL(blob),
        link = document.createElement("a");
      link.href = url;
      link.download = path.split("/").at(-1) ?? "source";
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) {
      if (!source.signal.aborted) setError(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog title={path.split("/").at(-1) ?? path} onClose={onClose} wide>
      <div className="system-file-dialog">
        <header>
          <code>{path.replace(/^design-system\//, "")}</code>
          <Button
            icon="download"
            onClick={() => void download()}
            disabled={busy}
          >
            {busy ? localized("Загружаем…") : localized("Скачать файл")}
          </Button>
        </header>
        {file && (
          <p className="system-muted">
            {file.mimeType} · {fileSize(file.size)}
          </p>
        )}
        {image ? (
          <div className="system-file-image">
            <img src={image} alt={file?.path.split("/").at(-1) ?? path} />
          </div>
        ) : file?.text ? (
          <SystemDocument
            key={path}
            source={source}
            path={path}
            onFile={onFile}
            immediate
          />
        ) : (
          !error && (
            <p className="system-muted">
              {file?.mimeType.startsWith("image/")
                ? localized("Загружаем изображение…")
                : localized("Этот файл можно скачать в исходном формате.")}
            </p>
          )
        )}
        {error && (
          <p className="system-inline-error" role="alert">
            {error}
          </p>
        )}
      </div>
    </Dialog>
  );
}
