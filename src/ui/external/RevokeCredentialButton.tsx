import { Button, Icon } from "../primitives.js";

export function RevokeCredentialButton({ label, disabled, onClick }: { label: string; disabled?: boolean; onClick(): void }) {
  return <Button variant="ghost" className="account-icon account-danger" aria-label={label} data-tooltip={label} disabled={disabled} onClick={onClick}>
    <Icon name="trash" size={14} />
  </Button>;
}
