import { localized } from "./localizedCopy.js";
import { z } from "zod";
import { errorMessage, type DesignClient } from "./api.js";
import { useEffect, useRef, useState } from "react";
import { Button, Dialog, Icon } from "./primitives.js";
import { useWorkbenchLanguage } from "./workbenchI18n.js";

type McpClientTab = "claude" | "codex" | "cursor" | "json";

const TABS: ReadonlyArray<{ id: McpClientTab; label: string }> = [
  { id: "claude", label: "Claude" },
  { id: "codex", label: "Codex" },
  { id: "cursor", label: "Cursor" },
  { id: "json", label: "JSON" },
];

function snippetHeading(tab: McpClientTab, lang: "ru" | "en"): string {
  switch (tab) {
    case "claude":
      return "Claude Code · .mcp.json";
    case "codex":
      return "Codex · config.toml";
    case "cursor":
      return "Cursor · .cursor/mcp.json";
    case "json":
      return lang === "en" ? "MCP configuration · JSON" : localized("Конфигурация MCP · JSON");
  }
}

function buildSnippet(tab: McpClientTab, origin: string, mode: string | undefined): string {
  const isRemote = mode === "server" || mode === "remote";
  if (tab === "codex") {
    if (isRemote) {
      return [
        "[mcp_servers.helpra-design]",
        `url = ${JSON.stringify(`${origin}/mcp`)}`,
        'bearer_token_env_var = "HELPRA_DESIGN_TOKEN"',
      ].join("\n");
    }
    return [
      "[mcp_servers.helpra-design]",
      'command = "npx"',
      'args = ["-y", "@helpra/design", "mcp"]',
    ].join("\n");
  }
  const serverConfig = isRemote
    ? {
        url: `${origin}/mcp`,
        headers: { Authorization: "Bearer <HELPRA_DESIGN_TOKEN>" },
      }
    : {
        command: "npx",
        args: ["-y", "@helpra/design", "mcp"],
      };
  return JSON.stringify({ mcpServers: { "helpra-design": serverConfig } }, null, 2);
}

export function McpSettingsDialog({
  client,
  onClose,
}: {
  client: DesignClient;
  onClose: () => void;
}) {
  const { language, t } = useWorkbenchLanguage();
  const [tab, setTab] = useState<McpClientTab>("claude");
  const [status, setStatus] = useState("");
  const [token, setToken] = useState("");
  const [tokenError, setTokenError] = useState("");
  const [issuing, setIssuing] = useState(false);
  const mode = client.identity?.mode;
  const timerRef = useRef<number | undefined>(undefined);
  const code = buildSnippet(tab, client.origin, mode);

  useEffect(() => () => window.clearTimeout(timerRef.current), []);

  async function copyText(text: string) {
    let copied = false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        copied = true;
      }
    } catch {
      copied = false;
    }
    setStatus(
      copied
        ? t("dsCopied")
        : language === "en"
          ? "Select and copy the snippet manually"
          : "Выделите и скопируйте текст вручную",
    );
    window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => setStatus(""), 3000);
  }

  async function issueToken() {
    setIssuing(true);
    setTokenError("");
    try {
      const issued = await client.requestJson("/api/auth/agent-tokens", { method: "POST", body: {} },
        z.object({ token: z.string().regex(/^hd_agt_[A-Za-z0-9_-]{43}$/) }));
      setToken(issued.token);
    } catch (error) { setTokenError(errorMessage(error)); }
    finally { setIssuing(false); }
  }

  return (
    <Dialog title="MCP settings" onClose={onClose}>
      <div className="dialog-body mcp-dialog-body" data-testid="mcp-settings-dialog">
        <div className="segmented mcp-client-tabs" role="tablist" aria-label="MCP client">
          {TABS.map((item) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={tab === item.id}
              className={tab === item.id ? "active" : ""}
              onClick={() => setTab(item.id)}
            >
              {item.label}
            </button>
          ))}
        </div>
        <div className="mcp-code-box" role="tabpanel">
          <div className="mcp-code-heading">
            <span>{snippetHeading(tab, language)}</span>
            <Button variant="ghost" icon="copy" className="mcp-copy-btn" onClick={() => void copyText(code)}>
              {language === "en" ? "Copy" : "Копировать"}
            </Button>
          </div>
          <pre>
            <code>{code}</code>
          </pre>
        </div>
        {mode === "remote" && (
          <div className="mcp-code-box">
            <div className="mcp-code-heading">
              <span>{language === "en" ? "Agent token" : "Ключ агента"}</span>
              {token ? (
                <Button variant="ghost" icon="copy" onClick={() => void copyText(token)}>
                  {language === "en" ? "Copy" : "Копировать"}
                </Button>
              ) : (
                <Button variant="ghost" disabled={issuing} onClick={() => void issueToken()}>
                  {language === "en" ? "Issue token" : "Выпустить ключ"}
                </Button>
              )}
            </div>
            {token && <pre data-private=""><code>{token}</code></pre>}
            {tokenError && <p role="alert">{tokenError}</p>}
          </div>
        )}
        {status && (
          <div className="mcp-copy-feedback" role="status">
            <Icon name="check" size={14} />
            <span>{status}</span>
          </div>
        )}
        <footer>
          <Button variant="primary" onClick={onClose}>
            {t("close")}
          </Button>
        </footer>
      </div>
    </Dialog>
  );
}
