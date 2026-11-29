import "../styles.css";
import type { ReactNode } from "react";
import { cx } from "../class-names";

export interface WindowProps {
  title: ReactNode;
  icon?: ReactNode;
  tools?: ReactNode;
  detached?: boolean;
  children?: ReactNode;
  className?: string;
}

export function Window({ title, icon, tools, detached, children, className }: WindowProps) {
  return (
    <section className={cx("helpra-window", detached && "helpra-window--detached", className)}
      aria-label={typeof title === "string" ? title : undefined}>
      <header className="helpra-window__bar">
        <h1 className="helpra-window__title">{icon}{title}</h1>
        {tools && <div className="helpra-window__tools">{tools}</div>}
      </header>
      <div className="helpra-window__body helpra-scroll">{children}</div>
    </section>
  );
}
