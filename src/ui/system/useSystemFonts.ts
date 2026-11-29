import { localized } from "../localizedCopy.js";
import { useEffect, useState } from "react";
import { errorMessage } from "../api.js";
import type { SystemBrowserSource } from "./systemBrowser.types.js";
import { systemMember } from "./systemCatalog.js";
import { record, text } from "./systemTokens.js";

export function useSystemFonts(
  source: SystemBrowserSource,
  data: unknown,
  visible: boolean,
) {
  const [families, setFamilies] = useState<ReadonlyMap<string, string>>(
    new Map(),
  );
  const [errors, setErrors] = useState<string[]>([]);
  useEffect(() => {
    if (!visible) return;
    let cancelled = false;
    const faces: FontFace[] = [];
    const fonts = record(data).fonts;
    if (!Array.isArray(fonts)) return;
    void Promise.allSettled(
      fonts.map(async (definition: unknown, index) => {
        const font = record(definition);
        const family = text(font.family);
        const path = text(font.file);
        const member = path ? systemMember(source.catalog, path) : undefined;
        if (!family || !member)
          throw new Error(localized("Файл шрифта отсутствует в каталоге."));
        const file = source.catalog.files.find((item) => item.path === member);
        if (!file?.mimeType.startsWith("font/"))
          throw new Error(localized("Неподдерживаемый файл шрифта."));
        const bytes = await source.blob(member);
        const name = `HelpraSystem-${source.systemDigest.slice(7, 19)}-${index}`;
        const face = new FontFace(name, await bytes.arrayBuffer(), {
          weight: text(font.weight) ?? "normal",
          style: text(font.style) ?? "normal",
          display: "swap",
        });
        await face.load();
        if (cancelled || source.signal.aborted) return null;
        document.fonts.add(face);
        faces.push(face);
        return { family, name };
      }),
    ).then((results) => {
      if (cancelled || source.signal.aborted) return;
      const loaded = results.flatMap((result) =>
        result.status === "fulfilled" && result.value
          ? [[result.value.family, result.value.name] as const]
          : [],
      );
      setFamilies(new Map(loaded));
      setErrors(
        results.flatMap((result) =>
          result.status === "rejected" ? [errorMessage(result.reason)] : [],
        ),
      );
    });
    return () => {
      cancelled = true;
      faces.forEach((face) => document.fonts.delete(face));
    };
  }, [source, data, visible]);
  return { families, errors };
}
