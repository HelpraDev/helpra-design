import { Button, Icon } from '../primitives.js';
import { usePopover } from '../usePopover.js';
import { useWorkbenchLanguage } from '../workbenchI18n.js';
import { localized } from '../localizedCopy.js';
import { Avatar } from '../AccountSkeleton.js';
import { externalCopy } from './copy.js';
import { AccountLink } from './AccountLink.js';
import { publicSandbox } from '../publicSandbox.js';

export type HomeAccount = { name: string; email?: string; busy: boolean; admin: boolean };

export function HomeAccountMenu({ account, onSignOut }: { account: HomeAccount; onSignOut(): void }) {
  const { language } = useWorkbenchLanguage();
  const copy = externalCopy[language];
  const menu = usePopover(false);
  return <div className="external-account-menu home-account-menu">
    <Button {...menu.trigger} variant="ghost" className="home-account-trigger" data-testid="home-account-trigger">
      <Avatar name={account.name} single />
      <span className="home-account-copy" data-private="">
        <span>{account.name}</span>
        {account.email && <small>{publicSandbox && account.admin ? `${localized('Админ')} · ` : ''}{account.email}</small>}
      </span>
      <span className="account-menu-chevron"><Icon name="arrow" size={12} /></span>
    </Button>
    <div {...menu.panel} className="external-account-popover home-account-popover" role="group" aria-label={localized('Настройки аккаунта')}>
      <AccountLink page="profile" onClick={menu.close}><Icon name="settings" />{language === 'ru' ? 'Настройки' : 'Settings'}</AccountLink>
      {!publicSandbox && <>
        <hr />
        <Button variant="ghost" icon="logout" disabled={account.busy} onClick={() => { menu.close(); onSignOut(); }}>{copy.signOut}</Button>
      </>}
    </div>
  </div>;
}
