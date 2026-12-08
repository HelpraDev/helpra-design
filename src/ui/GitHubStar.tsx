import { useEffect, useId, useState } from "react";
import { Button, Icon } from "./primitives.js";
import { ButtonLink } from "./ButtonLink.js";
import { helpraDesignRepository } from "./publicSandbox.js";
import { useWorkbenchLanguage } from "./workbenchI18n.js";
import { Toast } from "./Toaster.js";
import {
  dismissGitHubStarPrompt,
  gitHubStarPromptStatus,
  subscribeGitHubStarPrompt,
  type GitHubStarAction,
} from "./githubStarPrompt.js";
import "./github-star.css";

const copy = {
  ru: {
    title: "Нравится Helpra Design?",
    body: "Звезда на GitHub помогает проекту расти и находить новых пользователей.",
    star: "Поставить звезду",
    later: "Позже",
    close: "Больше не показывать",
  },
  en: {
    title: "Enjoying Helpra Design?",
    body: "A star on GitHub helps the project grow and reach more people.",
    star: "Star on GitHub",
    later: "Later",
    close: "Don't show again",
  },
} as const;

export function GitHubStarPrompt() {
  const { language } = useWorkbenchLanguage();
  const text = copy[language];
  const titleId = useId();
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    function refresh() {
      clearTimeout(timer);
      const status = gitHubStarPromptStatus();
      setVisible(status.visible);
      if (status.wakeAt !== undefined) {
        timer = setTimeout(refresh, Math.min(status.wakeAt - Date.now(), 2_147_483_647));
      }
    }
    const unsubscribe = subscribeGitHubStarPrompt(refresh);
    refresh();
    return () => {
      unsubscribe();
      clearTimeout(timer);
    };
  }, []);

  function dismiss(action: GitHubStarAction) {
    setVisible(false);
    dismissGitHubStarPrompt(action);
  }

  return (
    <Toast open={visible} layout="column" surface="panel" elevation="lift"
      className="github-star-prompt" role="complementary" aria-labelledby={titleId}>
      <div className="github-star-heading">
        <h2 id={titleId}><Icon name="star" size={18} /><span>{text.title}</span></h2>
        <Button className="github-star-close" variant="ghost" icon="close" aria-label={text.close}
          onClick={() => dismiss("close")} />
      </div>
      <p>{text.body}</p>
      <div className="github-star-actions">
        <ButtonLink variant="primary" size="sm" href={helpraDesignRepository} target="_blank" rel="noopener noreferrer"
          onClick={() => dismiss("star")} onAuxClick={event => { if (event.button === 1) dismiss("star"); }}>
          <Icon name="star" size={14} />{text.star}
        </ButtonLink>
        <Button variant="ghost" onClick={() => dismiss("later")}>{text.later}</Button>
      </div>
    </Toast>
  );
}
