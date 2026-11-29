import type { SystemBrowserSource } from "./systemBrowser.types.js";
import { record, text } from "./systemTokens.js";
import { SystemDocument } from "./SystemDocument.js";
import { SystemPreviewFrame } from "./SystemPreviewFrame.js";

export function SystemOverview({
  source,
  path,
  onFile,
}: {
  source: SystemBrowserSource;
  path?: string;
  onFile: (path: string) => void;
}) {
  const cover = source.catalog.previews.find(
    (preview) => preview.name === "Cover",
  );
  const manifest = record(source.catalog.manifest?.data);
  return (
    <>
      {cover && (
        <SystemPreviewFrame
          source={source}
          preview={cover}
          theme="light"
          cover
        />
      )}
      {path ? (
        <SystemDocument source={source} path={path} onFile={onFile} />
      ) : (
        <div className="system-overview-metadata">
          {text(manifest.description) && <p>{text(manifest.description)}</p>}
          <dl>
            {["name", "namespace", "version", "manifestVersion"].flatMap(
              (key) =>
                typeof manifest[key] === "string" ||
                typeof manifest[key] === "number"
                  ? [
                      <div key={key}>
                        <dt>{key}</dt>
                        <dd>{String(manifest[key])}</dd>
                      </div>,
                    ]
                  : [],
            )}
          </dl>
        </div>
      )}
    </>
  );
}
