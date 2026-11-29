import { localized } from "../localizedCopy.js";
import { useEffect, useState } from "react";
import { Button, Icon } from "../primitives.js";
import { errorMessage } from "../api.js";
import type { SystemBrowserSource } from "./systemBrowser.types.js";
import { fileSize, systemAssets } from "./systemCatalog.js";
import { useSystemVisibility } from "./useSystemVisibility.js";

function AssetThumbnail({
  source,
  path,
}: {
  source: SystemBrowserSource;
  path: string;
}) {
  const visibility = useSystemVisibility<HTMLSpanElement>();
  const [state, setState] = useState({ url: "", error: "" });
  useEffect(() => {
    if (!visibility.visible) return;
    let cancelled = false;
    void source
      .image(path)
      .then((url) => {
        if (!cancelled && !source.signal.aborted) setState({ url, error: "" });
      })
      .catch((error: unknown) => {
        if (!cancelled && !source.signal.aborted)
          setState({ url: "", error: errorMessage(error) });
      });
    return () => {
      cancelled = true;
    };
  }, [source, path, visibility.visible]);
  return (
    <span className="system-asset-thumbnail" ref={visibility.ref}>
      {state.url ? (
        <img src={state.url} alt="" loading="lazy" />
      ) : (
        <Icon name="file" />
      )}
      {state.error && (
        <span className="system-visually-hidden">{state.error}</span>
      )}
    </span>
  );
}

export function SystemAssets({
  source,
  query,
  onFile,
}: {
  source: SystemBrowserSource;
  query: string;
  onFile: (path: string) => void;
}) {
  return (
    <div className="system-assets">
      {systemAssets(source.catalog).map((group) => {
        const paths = group.paths.filter(
          (path) =>
            !query ||
            localized("ассеты %1 %2", group.name, path).toLowerCase().includes(query),
        );
        if (!paths.length) return null;
        return (
          <div className="system-asset-group" key={group.name}>
            <h3>{group.name}</h3>
            <ul>
              {paths.map((path) => {
                const file = source.catalog.files.find(
                  (file) => file.path === path,
                );
                return (
                  <li key={path}>
                    <Button variant="ghost" onClick={() => onFile(path)}>
                      <AssetThumbnail source={source} path={path} />
                      <span>
                        <code>{path.split("/").at(-1)}</code>
                        <small>
                          {file?.mimeType.replace("image/", "")} ·{" "}
                          {fileSize(file?.size ?? 0)}
                        </small>
                      </span>
                    </Button>
                  </li>
                );
              })}
            </ul>
          </div>
        );
      })}
    </div>
  );
}
