import { Icon } from "./icons.js";

export function ProjectMemberCount({ count, label }: { count: number; label?: string }) {
  return <span className="project-member-count-value" role={label ? "img" : undefined} aria-label={label}>
    <Icon name="user" size={15} />
    {count}
  </span>;
}
