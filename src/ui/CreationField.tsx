import type { ReactNode } from "react";
import { Icon, type IconName } from "./icons.js";

export function CreationField({ icon, label, htmlFor, children }: {
  icon: IconName; label: string; htmlFor?: string; children: ReactNode;
}) {
  const caption = <><Icon name={icon} /><span>{label}</span></>;
  return <div className="creation-field">
    {htmlFor ? <label className="creation-field-label" htmlFor={htmlFor}>{caption}</label>
      : <span className="creation-field-label" aria-hidden="true">{caption}</span>}
    <div className="creation-field-control">{children}</div>
  </div>;
}
