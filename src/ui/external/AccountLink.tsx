import type { ComponentPropsWithoutRef } from "react";
import { publicSandbox } from "../publicSandbox.js";

export function accountHref(page?: string, project?: string): string {
  const query = new URLSearchParams();
  if (publicSandbox) {
    query.set("view", "home");
    if (page) query.set("settings", page);
  }
  if (project) query.set("project", project);
  const path = publicSandbox ? "" : page ? `/settings/${page}` : "/";
  return path + (query.size ? `?${query}` : "");
}

export function AccountLink({ page, project, ...props }: Omit<ComponentPropsWithoutRef<"a">, "href"> & {
  page?: string; project?: string;
}) {
  const embedded = publicSandbox && window.parent !== window;
  const href = accountHref(page, project);
  return <a {...props} href={embedded ? `./${href}` : href}
    target={embedded ? "_blank" : undefined} rel={embedded ? "noopener noreferrer" : undefined} />;
}
