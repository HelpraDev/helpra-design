import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  dsHexColorSchema,
  dsThemeIdSchema,
  dsTokenNameSchema,
  formatCssFontFamilyStack,
  parseCssFontFamilyStack,
  setDesignSystemTokensOutputSchema,
  type DesignSystemTokenPatch,
} from "../../../contracts/design-system-tokens.js";
import { helpraFocus } from "../../../contracts/helpra-focus.js";
import { errorMessage, type DesignClient } from "../../api.js";
import type { OpenDsTokenState } from "./openDsCatalogData.js";

export type OpenDsEdit = Extract<DesignSystemTokenPatch, { kind: "color" | "fontFamily" | "spacing" | "radius" | "fontSize" | "fontWeight" | "lineHeight" | "transition" }>;

function patchKey(patch: OpenDsEdit): string {
  return patch.kind === "color" ? `color:${patch.name}:${patch.theme}` : `${patch.kind}:${patch.name}`;
}

function applyPatchToState(prev: OpenDsTokenState, patch: OpenDsEdit): OpenDsTokenState {
  switch (patch.kind) {
    case "color": {
      const upper = patch.value.toUpperCase();
      const existing = prev.colors[patch.name];
      return {
        ...prev,
        colors: {
          ...prev.colors,
          [patch.name]: { ...existing, [patch.theme]: upper },
        },
      };
    }
    case "fontFamily":
      return {
        ...prev,
        fontFamilies: { ...prev.fontFamilies, [patch.name]: patch.value },
      };
    case "spacing":
      return { ...prev, spacing: { ...prev.spacing, [patch.name]: patch.value } };
    case "radius":
      return { ...prev, radii: { ...prev.radii, [patch.name]: patch.value } };
    case "fontSize":
      return { ...prev, fontSizes: { ...prev.fontSizes, [patch.name]: patch.value } };
    case "fontWeight":
      return { ...prev, fontWeights: { ...prev.fontWeights, [patch.name]: patch.value } };
    case "lineHeight":
      return { ...prev, lineHeights: { ...prev.lineHeights, [patch.name]: patch.value } };
    case "transition": {
      const existing = prev.transitions[patch.name] ?? { durationMs: patch.value, suffix: "" };
      return {
        ...prev,
        transitions: {
          ...prev.transitions,
          [patch.name]: { ...existing, durationMs: patch.value },
        },
      };
    }
  }
}

export function buildScopedTokenCss(instanceId: string, tokens: OpenDsTokenState): string {
  const scope = `.ds-shell[data-ds-instance="${instanceId}"]`;
  const sharedLines: string[] = [];
  for (const [name, stack] of Object.entries(tokens.fontFamilies)) {
    try {
      const safeStack = formatCssFontFamilyStack(parseCssFontFamilyStack(stack));
      sharedLines.push(`  --${name}: ${safeStack};`);
    } catch {
      // Ignore invalid untrusted font stacks when building scoped preview CSS.
    }
  }
  for (const [name, val] of Object.entries(tokens.spacing)) {
    if (Number.isFinite(val)) sharedLines.push(`  --${name}: ${val === 0 ? "0" : `${val}px`};`);
  }
  for (const [name, val] of Object.entries(tokens.radii)) {
    if (Number.isFinite(val)) sharedLines.push(`  --${name}: ${val}px;`);
  }
  for (const [name, val] of Object.entries(tokens.fontSizes)) {
    if (Number.isFinite(val)) sharedLines.push(`  --${name}: ${val}px;`);
  }
  for (const [name, val] of Object.entries(tokens.fontWeights)) {
    if (Number.isFinite(val)) sharedLines.push(`  --${name}: ${val};`);
  }
  for (const [name, val] of Object.entries(tokens.lineHeights)) {
    if (Number.isFinite(val)) sharedLines.push(`  --${name}: ${val};`);
  }
  for (const [name, val] of Object.entries(tokens.transitions)) {
    if (Number.isFinite(val.durationMs) && !/[;{}\r\n]/.test(val.suffix)) {
      sharedLines.push(`  --${name}: ${val.durationMs}ms${val.suffix};`);
    }
  }

  const selectors = tokens.themes.flatMap(({ id }) => {
    if (!dsThemeIdSchema.safeParse(id).success) return [];
    return [{ id, nested: `${scope} [data-theme="${id}"]` }];
  });
  const shared = `${[scope, ...selectors.map(({ nested }) => nested)].join(",\n")} {\n${sharedLines.join("\n")}\n}`;
  const palettes = selectors.map(({ id, nested }) => {
    const light = id === "light";
    const dark = id === "dark";
    const targets = light
      ? [`:root[data-theme="light"] ${scope}`, nested]
      : dark
        ? [`:root:not([data-theme="light"]) ${scope}`, nested]
        : [nested];
    const lines = Object.entries(tokens.colors).flatMap(([name, palette]) => {
      const value = palette[id] ?? (!light && !dark ? palette.dark : undefined);
      const canonicalFieldFocus = name === "field-focus-ring"
        && (value === helpraFocus.light.field || value === helpraFocus.dark.field);
      return dsTokenNameSchema.safeParse(name).success && (canonicalFieldFocus || dsHexColorSchema.safeParse(value).success)
        ? [`  --${name}: ${value};`]
        : [];
    });
    return `${targets.join(",\n")} {\n${lines.join("\n")}\n}`;
  });
  return [shared, ...palettes].join("\n");
}

export function useOpenDsPersistence(
  client: DesignClient,
  systemId: string,
  initialRevision: string,
  initialTokens: OpenDsTokenState,
) {
  const rawId = useId();
  const instanceId = useMemo(() => rawId.replace(/[^a-zA-Z0-9_-]/g, ""), [rawId]);
  const canEdit = client.can("design_set_design_system_tokens");
  const [tokens, setTokens] = useState<OpenDsTokenState>(() => initialTokens);
  const [contentRevision, setContentRevision] = useState(initialRevision);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");

  const mountedRef = useRef(true);
  const revisionRef = useRef(initialRevision);
  const committedTokensRef = useRef<OpenDsTokenState>(initialTokens);
  const pendingRef = useRef(new Map<string, OpenDsEdit>());
  const flushingRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const dismissSaveError = useCallback(() => {
    setSaveError("");
  }, []);

  const flushQueue = useCallback(async () => {
    if (flushingRef.current || !canEdit) return;
    flushingRef.current = true;
    if (mountedRef.current) setSaving(true);
    try {
      while (pendingRef.current.size > 0) {
        const batch = [...pendingRef.current.values()];
        pendingRef.current.clear();
        const response = await client.operation(
          "design_set_design_system_tokens",
          {
            systemId,
            expectedRevision: revisionRef.current,
            patches: batch,
          },
          setDesignSystemTokensOutputSchema,
        );
        revisionRef.current = response.contentRevision;
        let nextCommitted = committedTokensRef.current;
        for (const patch of batch) {
          nextCommitted = applyPatchToState(nextCommitted, patch);
        }
        committedTokensRef.current = nextCommitted;
        if (mountedRef.current) {
          setContentRevision(response.contentRevision);
          setSaveError("");
        }
      }
    } catch (reason) {
      pendingRef.current.clear();
      if (mountedRef.current) {
        setTokens(committedTokensRef.current);
        setSaveError(errorMessage(reason));
      }
    } finally {
      flushingRef.current = false;
      if (mountedRef.current) setSaving(false);
    }
  }, [canEdit, client, systemId]);

  const applyPatch = useCallback(
    (patch: OpenDsEdit) => {
      setTokens((prev) => applyPatchToState(prev, patch));
      if (!canEdit) return;
      pendingRef.current.set(patchKey(patch), patch);
      void flushQueue();
    },
    [canEdit, flushQueue],
  );

  const scopedCss = useMemo(() => buildScopedTokenCss(instanceId, tokens), [instanceId, tokens]);

  return {
    instanceId,
    contentRevision,
    canEdit,
    tokens,
    saving,
    saveError,
    dismissSaveError,
    scopedCss,
    applyPatch,
  };
}
