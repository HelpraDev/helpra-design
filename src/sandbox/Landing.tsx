import { AppState, Card } from "@helpra/ui/primitives";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Brand } from "../ui/Brand.js";
import { HeaderGitHubLink, HeaderPreferences } from "../ui/HeaderControls.js";
import { MotionTabs } from "../ui/MotionSelection.js";
import { useStartupReady } from "../ui/StartupSplash.js";
import { useScrollFade } from "../ui/useScrollFade.js";
import { useUiTheme, type UiTheme } from "../ui/uiTheme.js";
import { useWorkbenchLanguage, type Language } from "../ui/workbenchI18n.js";
import { landingCopy } from "./landingCopy.js";
import type { LandingHomeReadiness } from "./landingHomeReadiness.js";
import { SetupCommand } from "./SetupCommand.js";
import { sandboxFramePermissions } from "../ui/publicSandbox.js";
import "./landing.css";

function landingHomeDocument(theme: UiTheme, language: Language): string {
  return `<!doctype html>
<html lang="${language}" data-theme="${theme}" data-sandbox="landing-home">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <link rel="stylesheet" href="./assets/startup-theme.css">
  <link rel="stylesheet" href="./sandbox.css">
  <script src="./sandbox.js" defer></script>
</head>
<body><div id="root"></div></body>
</html>`;
}

export function Landing({ homeReadiness }: { homeReadiness: LandingHomeReadiness }) {
  const { language, t } = useWorkbenchLanguage();
  const theme = useUiTheme();
  const copy = landingCopy[language];
  const scroll = useRef<HTMLDivElement>(null);
  useScrollFade(scroll);
  const embedded = window.parent !== window;
  // A network response cannot be framed through the opaque Landing artboard under frame-ancestors 'self'.
  const [homeSource] = useState(() => embedded
    ? { srcDoc: landingHomeDocument(theme, language) }
    : { src: `./preview.html?${new URLSearchParams({ example: "home", theme, lang: language })}` });
  const [homeStatus, setHomeStatus] = useState<Awaited<LandingHomeReadiness["ready"]>>();
  const latestPreferences = useRef({ theme, locale: language });
  const homeReady = useRef(false);
  useLayoutEffect(() => {
    latestPreferences.current = { theme, locale: language };
    if (homeReady.current) homeReadiness.sendPreferences(latestPreferences.current);
  }, [homeReadiness, language, theme]);
  useEffect(() => {
    let mounted = true;
    void homeReadiness.ready.then(status => {
      if (!mounted) return;
      homeReady.current = status === "rendered";
      if (homeReady.current) homeReadiness.sendPreferences(latestPreferences.current);
      setHomeStatus(status);
    });
    return () => { mounted = false; homeReady.current = false; };
  }, [homeReadiness]);
  useStartupReady(homeStatus !== undefined);

  return <div className="landing" data-scroll-shell="">
    <header className="home-topbar landing-header" data-page-header="">
      <Brand variant="home" />
      <nav aria-label={copy.navigation}>
        <a href="#features">{copy.features}</a>
        <a href="#workflow">{copy.workflow}</a>
        <a href="#quickstart">{copy.quickstart}</a>
      </nav>
      <div className="landing-controls"><HeaderPreferences /><HeaderGitHubLink /></div>
    </header>
    <div className="site-scroll" ref={scroll} data-header-scroll="">
      <main className="landing-content">
        <section className="landing-hero">
          <h1>{copy.title} <em>{copy.titleAccent}</em></h1>
          <p>{copy.intro}</p>
          <div className="landing-controls">
            <HeaderGitHubLink label={copy.github} primary />
            <a className="landing-text-link" href="#quickstart">{copy.quickstart}</a>
          </div>
        </section>
        {homeStatus === "unavailable"
          ? <div className="landing-home landing-home-error"><AppState kind="error" variant="panel" title={t("previewUnavailable")} /></div>
          : <iframe className="landing-home" title={copy.homePreview} {...homeSource} ref={homeReadiness.ref}
              inert={embedded || undefined} sandbox={sandboxFramePermissions} referrerPolicy="no-referrer" />}
        <section className="landing-section" id="features" aria-labelledby="landing-features">
          <h2 id="landing-features">{copy.featuresTitle}</h2>
          <div className="landing-features">
            {copy.capabilities.map(([title, description]) => <Card as="article" key={title} padding="md">
              <h3>{title}</h3>
              <p>{description}</p>
            </Card>)}
          </div>
        </section>
        <section className="landing-section" id="workflow" aria-labelledby="landing-workflow">
          <h2 id="landing-workflow">{copy.workflowTitle}</h2>
          <ol className="landing-workflow">
            {copy.steps.map(([title, description]) => <li key={title}>
              <h3>{title}</h3><p>{description}</p>
            </li>)}
          </ol>
        </section>
        <section className="landing-section" id="quickstart" aria-labelledby="landing-quickstart">
          <h2 id="landing-quickstart">{copy.quickstart}</h2>
          <Quickstart copy={copy} />
        </section>
      </main>
      <footer className="landing-footer">
        <span>Helpra Design · Apache-2.0</span>
        <HeaderGitHubLink />
      </footer>
    </div>
  </div>;
}

function Quickstart({ copy }: { copy: (typeof landingCopy)[keyof typeof landingCopy] }) {
  const [mode, setMode] = useState("local");
  return <Card padding="md" className="landing-quickstart">
    <MotionTabs label={copy.launchMode} activeTabId={mode} onTabChange={setMode}
      items={[{ id: "local", label: copy.local }, { id: "server", label: copy.server }]}
      panel={mode === "local" ? <><p>{copy.localDescription}</p><SetupCommand /></>
        : <><p>{copy.serverDescription}</p><HeaderGitHubLink label={copy.github} /></>} />
  </Card>;
}
