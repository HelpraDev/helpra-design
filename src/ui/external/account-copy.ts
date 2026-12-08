import type { ExternalRole, Invitation } from "../../contracts/external-account.js";
import type { ProjectPermission } from "../../contracts/external-access.js";
import { gitlabTokenScopeRequired } from "../../contracts/external-integrations.js";
import { useWorkbenchLanguage, type Language } from "../workbenchI18n.js";
import { ExternalAuthError } from "./api.js";
import { publicSandbox } from "../publicSandbox.js";
import { gitLibraryCopy } from "../gitLibraryCopy.js";

export const accountLabels = {
  home: ["Главная", "Home"],
  profile: ["Профиль", "Profile"],
  tokens: ["Токены доступа", "Access tokens"],
  devices: ["Устройства", "Devices"],
  integrations: ["Git и почта", publicSandbox ? "Git & Email" : "Git and mail"],
  people: ["Сотрудники", "People"],
  projects: ["Доступ к проектам", "Project access"],
  roles: ["Роли и права", publicSandbox ? "Roles & Permissions" : "Roles"],
  rolesList: ["Роли", "Roles"],
  settings: ["Настройки аккаунта", "Account settings"],
  admin: ["Админ", "Admin"],
  member: ["Сотрудник", "Member"],
  loading: ["Загрузка…", "Loading…"],
  failed: ["Не удалось выполнить действие. Повторите попытку.", "The action could not be completed. Try again."],
  unavailable: ["Этот раздел пока недоступен.", "This section is currently unavailable."],
  cancel: ["Отмена", "Cancel"],
  close: ["Закрыть", "Close"],
  save: ["Сохранить", "Save"],
  saved: ["Изменения сохранены.", "Changes saved."],
  saving: ["Сохраняем изменения…", "Saving changes…"],
  add: ["Добавить", "Add"],
  edit: ["Изменить", "Edit"],
  remove: ["Удалить", "Remove"],
  revoke: ["Отозвать", "Revoke"],
  confirm: ["Подтвердить", "Confirm"],
  previous: ["Назад", "Previous"],
  next: ["Далее", "Next"],
  copied: ["Ссылка скопирована.", "Link copied."],
  copy: ["Копировать ссылку", "Copy link"],
  copyManual: ["Выделите и скопируйте ссылку.", "Select and copy the link."],
  copyOnce: ["Одноразовая ссылка", "One-time link"],
  role: ["Роль", "Role"],
  defaultRole: ["Роль по умолчанию", "Default role"],
  platformRole: ["Права в админке", "Instance role"],
  instanceRole: ["Роль в системе", "Instance role"],
  adminAccess: ["Полный доступ ко всем проектам", "Full access to all projects"],
  promoteHelp: ["Администратор получит доступ ко всем проектам. Индивидуальные назначения будут сняты.", "The admin gets access to all projects. Individual project assignments will be cleared."],
  demoteHelp: ["Отметьте проекты, к которым сотрудник сохранит доступ. В них будет действовать выбранная роль по умолчанию.", "Choose which projects the member may keep access to. The selected default role applies to each assignment."],
  adminHelp: ["полный доступ ко всем проектам и настройкам платформы.", "full access to all projects and instance settings."],
  defaultHelp: ["применяется к сотруднику при добавлении в проект. В проекте её можно изменить.", "is assigned when a member joins a project. It can be overridden for that project."],
  roleNotes: ["Пояснения к ролям", "Role explanations"],
  configureRolePermissions: ["Настроить роли и права", "Configure roles and permissions"],
  projectRoleHelp: ["Участники видят макеты своего проекта. Действия с макетами зависят от назначенной роли.", "Members can view their project's designs. The assigned role determines what they can do with those designs."],
  directory: ["Сотрудники и приглашения", "People and invitations"],
  invite: ["Пригласить", "Invite"],
  inviteCreate: ["Создать приглашение", "Create invitation"],
  inviteCreating: ["Создаём приглашение…", "Creating invitation…"],
  inviteReady: ["Приглашение готово", "Invitation ready"],
  inviteActive: ["Активные приглашения", "Active invitations"],
  inviteEmpty: ["Активных приглашений нет.", "No active invitations."],
  inviteByLink: ["Приглашение по ссылке", "Link invitation"],
  optionalEmail: ["Email · необязательно", "Email · optional"],
  revokeInvite: ["Отозвать приглашение", "Revoke invitation"],
  revokeInviteHelp: ["По этой ссылке больше нельзя будет создать аккаунт.", "This link will no longer create an account."],
  rotateInvite: ["Выпустить новую ссылку", "Issue a new link"],
  rotateInviteHelp: ["Предыдущая ссылка перестанет работать.", "The previous link will stop working."],
  rotateAndSend: ["Выпустить и отправить", "Issue and send"],
  rotateAndSendHelp: ["Для отправки письма нужна новая ссылка. Предыдущая ссылка перестанет работать.", "Sending this email requires a new link. The previous link will stop working."],
  deliveryLink: ["без email", "no email"],
  deliveryUnavailable: ["письмо не отправлено", "mail not sent"],
  deliveryQueued: ["ожидает отправки", "queued"],
  deliveryRetrying: ["временный сбой · повтор запланирован", "temporary failure · retry scheduled"],
  deliverySent: ["письмо отправлено", "mail sent"],
  deliveryFailed: ["не удалось отправить письмо", "mail delivery failed"],
  retryInviteMail: ["Отправить письмо повторно", "Retry sending email"],
  retryInviteQueued: ["Письмо поставлено в очередь.", "The email has been queued."],
  deliveryTransportChanged: ["Настройки SMTP изменились.", "SMTP settings changed."],
  deliveryExpired: ["Срок доставки истёк.", "The delivery expired."],
  inviteMailOff: ["Почта недоступна. Скопируйте ссылку и передайте её вручную.", "Mail is unavailable. Copy the link to share it manually."],
  deletePerson: ["Удалить сотрудника", "Remove member"],
  disablePersonHelp: ["Доступ к проектам и активные сеансы сотрудника будут отозваны.", "The member’s project access and active sessions will be revoked."],
  employeeProjects: ["Проекты сотрудника", "Member’s projects"],
  noEmployeeProjects: ["Проекты пока не назначены.", "No projects assigned."],
  noProjects: ["Проектов пока нет.", "There are no projects yet."],
  adminsOnly: ["Доступен только админам", "Admins only"],
  participants: ["Участники проекта", "Project members"],
  addMember: ["Добавить сотрудника", "Add a member"],
  memberSearch: ["Поиск по имени или email", "Search by name or email"],
  noCandidates: ["Подходящих сотрудников нет.", "No matching people."],
  removeMember: ["Отозвать доступ к проекту", "Remove project access"],
  removeMemberHelp: ["Сотрудник потеряет доступ к этому проекту.", "The member will lose access to this project."],
  useJoinedRole: ["Вернуть назначенную роль", "Restore assigned role"],
  renameProject: ["Переименовать проект", "Rename project"],
  deleteProject: ["Удалить проект", "Delete project"],
  deleteProjectHelp: ["Проект будет перемещён в корзину, а доступ к нему будет отозван.", "The project will move to the trash and its access will be revoked."],
  projectName: ["Название проекта", "Project name"],
  gitProfile: ["Профиль Git", "Git profile"],
  repository: ["Репозиторий", "Repository"],
  branch: ["Ветка", "Branch"],
  gitEmpty: ["Не подключён", "Unconnected"],
  addGitProfile: ["Добавить профиль", "Add profile"],
  createGitProfile: ["Добавить Git-профиль", "Add Git profile"],
  editGitProfile: ["Изменить Git-профиль", "Edit Git profile"],
  deleteGitProfile: ["Удалить Git-профиль", "Remove Git profile"],
  verifyProfile: ["Проверить подключение", "Check connection"],
  gitProfileDescription: ["Подключите Git вашей команды или заказчика. Репозиторий выбирается отдельно в каждом проекте.",
    "Connect your team’s or client’s Git account. Each project chooses its own repository."],
  gitProfilesEmpty: ["Git-профилей пока нет.", "No Git profiles yet."],
  gitDemoProfileDescription: ["Создайте демо-профиль Git для раздела «Доступ к проектам».", "Create a sample Git profile for Project access."],
  gitLabel: ["Название профиля", "Profile name"],
  gitExampleLabel: ["Например, Заказчик Альфа", "For example, Client Alpha"],
  gitProvider: ["Провайдер", "Provider"],
  gitToken: ["Токен доступа", "Access token"],
  gitTokenHint: ["Вставьте токен доступа", "Paste an access token"],
  gitStoredToken: ["Токен сохранён", "Token stored"],
  gitTokenHelp: ["PAT или токен сервисного аккаунта с доступом к нужным репозиториям.",
    "Use a PAT or service account token with access to the repositories you need."],
  gitlabOriginHelp: ["gitlab.com или адрес сервера заказчика.", "Use gitlab.com or your client’s server address."],
  githubOriginHelp: ["github.com или адрес GitHub Enterprise.", "Use github.com or your GitHub Enterprise address."],
  verifyAndSave: ["Проверить и сохранить", "Verify and save"],
  gitVerified: ["Подключение проверено", "Connection verified"],
  gitlabTokenScopeUnchecked: ["Проверьте права записи токена", "Check the token’s write access"],
  gitVerifiedNeeded: ["Проверьте профиль в разделе «Git и почта».", "Verify this profile in Git and mail."],
  gitCredentials: ["Git не принял токен. Проверьте его срок действия.", "Git rejected the token. Check whether it expired."],
  gitPermissions: ["Токену не хватает прав для чтения данных Git.", "The token lacks permission to read Git data."],
  gitRateLimited: ["Git ограничил частоту запросов. Повторите позже.", "Git rate limited requests. Try again later."],
  integrationNetwork: ["Не удалось подключиться к серверу.", "Could not connect to the server."],
  integrationDestination: ["Этот сервер должен разрешить оператор инстанса.", "The instance operator must allow this server."],
  integrationKey: ["Ключ шифрования недоступен. Восстановите файл ключа инстанса.", "Restore the instance’s encryption key file."],
  integrationCipher: ["Зашифрованные данные повреждены. Восстановите резервную копию или заново введите секрет.", "Encrypted data is damaged. Restore a backup or enter the secret again."],
  gitProfileInUse: ["Профиль используется проектами или дизайн-системами. Освободите привязки перед удалением или сменой сервера.", "This profile is used by projects or design systems. Remove the bindings before deleting it or changing its server."],
  gitProfileDuplicate: ["Профиль с таким названием уже есть.", "A profile with this name already exists."],
  deleteGitProfileHelp: ["Сохранённый токен этого профиля будет удалён.", "This profile’s saved token will be removed."],
  gitSecretRequired: ["Введите токен для выбранного провайдера и адреса.", "Enter a token for the selected provider and origin."],
  gitTargetMissing: ["Репозиторий или ветка недоступны.", "The repository or branch is unavailable."],
  gitReadOnly: ["Только чтение", "Read only"],
  gitArchived: ["В архиве", "Archived"],
  gitBranchProtected: ["Ветка защищена", "Protected branch"],
  gitReadOnlyHelp: ["Для этого репозитория или ветки доступно только чтение.", "This repository or branch is read-only."],
  gitlabTokenScopeRequired: ["Для привязки нужен токен GitLab с правом write_repository или api.",
    gitlabTokenScopeRequired.message],
  gitDefaultBranch: ["Ветка по умолчанию", "Default branch"],
  gitRepoEmpty: ["Нет доступных репозиториев", "No available repositories"],
  gitBranchEmpty: ["Нет доступных веток", "No available branches"],
  gitSubdir: ["Папка в репозитории", "Repository folder"],
  gitRoot: ["Корень репозитория", "Repository root"],
  gitEditSubdir: ["Изменить папку", "Edit folder"],
  gitWaiting: ["Ожидает первой синхронизации", "Waiting for first sync"],
  gitSaved: [publicSandbox ? "Сохранено в этой вкладке" : "Сохранено на сервере", publicSandbox ? "Saved in this tab" : "Saved on server"],
  gitSyncing: ["Отправляется в Git", "Syncing to Git"],
  gitSynced: ["Синхронизировано", "Synced"],
  gitBlocked: ["Синхронизация приостановлена", "Sync blocked"],
  gitQueued: ["В очереди", "Queued"],
  gitRemoteMoved: [gitLibraryCopy.gitAutoConflictReason.ru, gitLibraryCopy.gitAutoConflictReason.en],
  gitBaselineChanged: ["Исходники проекта и папки в Git расходятся.", "The project sources and the Git folder differ."],
  gitQueueBusy: ["Завершите синхронизацию перед изменением привязки.", "Finish synchronization before changing the binding."],
  gitRepairSource: ["Требуется восстановить журнал или сохранённую ревизию проекта.", "The project journal or saved revision needs recovery."],
  gitUnsupportedPaths: ["Git-операция затрагивает пути вне исходников проекта.", "The Git operation touches paths outside the project source."],
  gitImportBudget: ["Снимок Git превышает лимит импорта.", "The Git snapshot exceeds the import size limit."],
  gitBinaryUnavailable: ["Git недоступен на сервере.", "Git is unavailable on the server."],
  gitPushRejected: ["Удалённый репозиторий отклонил запись.", "The remote repository rejected the update."],
  gitPull: [gitLibraryCopy.gitAutoPull.ru, gitLibraryCopy.gitAutoPull.en],
  gitPullHelp: ["Редактор сверит текущую ревизию и проверит историю ветки перед применением.", "The editor will verify the current source revision and branch history before applying changes."],
  gitFirstBranch: ["Название первой ветки", "First branch name"],
  gitPublishFirstBranch: ["Создать ветку с исходниками", "Create branch with source"],
  gitPublishFirstBranchHelp: ["Редактор проверит, что репозиторий пуст, и создаст первый коммит в выбранной ветке.", "The editor will verify that the repository is empty and create the first commit on the selected branch."],
  gitPublish: ["Отправить исходники в пустую папку", "Send sources to an empty folder"],
  gitPublishHelp: ["В выбранной папке будет создан начальный коммит с исходниками проекта.", "An initial source commit will be created in the selected empty folder."],
  gitOverlap: ["Другой проект уже использует эту папку или вложенную в неё.", "Another project already uses this folder or an overlapping folder."],
  gitDisconnect: ["Снять привязку", "Remove binding"],
  gitDisconnectHelp: ["Проект останется в Helpra Design. Файлы в репозитории сохранятся.", "The project will stay in Helpra Design and its repository files will be preserved."],
  integrationRetry: ["Повторить", "Retry"],
  smtpTitle: ["Почта для приглашений (SMTP)", "Invitation email (SMTP)"],
  smtpSwitch: ["Включить почту для приглашений", "Enable invitation email"],
  smtpFill: ["Заполните настройки, чтобы отправлять приглашения по email", "Enter your mail settings to send invitations by email"],
  smtpHost: ["Хост", "Host"],
  smtpPort: ["Порт", "Port"],
  smtpLogin: ["Логин", "Login"],
  smtpPasswordHint: ["Пароль почтового аккаунта", "Mail account password"],
  smtpStoredPassword: ["Пароль сохранён", "Password stored"],
  smtpFrom: ["Отправитель", "Sender"],
  smtpTls: ["Шифрование", "Encryption"],
  smtpImplicit: ["TLS при подключении", "Implicit TLS"],
  smtpManual: ["Пока почта не настроена, передавайте приглашения по ссылке. После настройки они будут приходить на указанный email.",
    "Share the invitation link before setting up mail. Once configured, invitations are sent to the specified address."],
  smtpActive: ["SMTP подключён. Приглашения на email отправляются автоматически.", "SMTP is connected. Email invitations are sent automatically."],
  smtpTest: ["Отправить тестовое письмо", "Send test email"],
  smtpRecipient: ["Email получателя", "Recipient email"],
  smtpSend: ["Отправить", "Send"],
  smtpSent: ["Тестовое письмо отправлено.", "Test email sent."],
  smtpDemoTested: ["Демонстрационная проверка завершена.", "Demo check completed."],
  smtpAuthError: ["SMTP не принял логин или пароль.", "SMTP rejected the login or password."],
  smtpTlsError: ["Не удалось установить защищённое соединение с SMTP.", "Could not establish a trusted TLS connection to SMTP."],
  smtpRejected: ["SMTP отклонил письмо. Проверьте адреса отправителя и получателя.", "SMTP rejected the message. Check the sender and recipient addresses."],
  smtpTemporary: ["SMTP временно отклонил запрос. Повторите позже.", "SMTP temporarily rejected the request. Try again later."],
  smtpPasswordRequired: ["Введите пароль для этого SMTP-аккаунта.", "Enter the password for this SMTP account."],
  createRole: ["Создать роль", "Create role"],
  newRole: ["Новая роль", "New role"],
  deleteRole: ["Удалить роль", "Delete role"],
  deleteRoleHelp: ["Роль можно удалить, когда она не используется.", "A role can be removed when it is no longer in use."],
  roleName: ["Название", "Role name"],
  roleDescription: ["Описание · необязательно", "Description · optional"],
  roleDescriptionHint: ["Для кого эта роль", "Who this role is for"],
  permissions: ["Права роли", "Role permissions"],
  fixed: ["Неизменяемая роль", "Fixed role"],
  fixedRoleHelp: ["Системная роль с полным доступом ко всем проектам, дизайн-системам и настройкам. Права этой роли фиксированы.",
    "A system role with full access to all projects, design systems and settings. Its permissions are fixed."],
  systemRole: ["Системная", "System"],
  builtInRole: ["Встроенная", "Built-in"],
  customRole: ["Своя", "Custom"],
  baseRoleAccess: ["Любой участник может просматривать макеты своего проекта. Все авторизованные сотрудники могут просматривать все дизайн-системы.",
    "Project members can view their project’s artboards. All signed-in employees can view every design system."],
  roleConflict: ["Роль изменилась или используется сотрудниками, проектами или приглашениями.", "The role changed or is in use by people, projects, or invitations."],
  lastAdmin: ["В пространстве должен остаться хотя бы один активный админ.", "At least one active admin must remain."],
  conflict: ["Данные уже изменились. Обновите страницу и повторите действие.", "The data changed. Refresh the page and try again."],
  sessionExpired: ["Сеанс завершён. Войдите снова.", "Your session ended. Sign in again."],
  name: ["Имя", "Name"],
  yourName: ["Ваше имя", "Your name"],
  information: ["Информация", "Information"],
  registered: ["Дата регистрации", "Date registered"],
  assignedOnly: ["Доступ к назначенным проектам", "Access to assigned projects"],
  changePassword: ["Сменить пароль", "Change password"],
  changedPassword: ["Пароль изменён. Другие сеансы завершены.", "Password changed. Other sessions have ended."],
  password: ["Пароль", "Password"],
  currentPassword: ["Текущий пароль", "Current password"],
  newPassword: ["Новый пароль", "New password"],
  repeatPassword: ["Повторите пароль", "Repeat password"],
  choosePassword: ["Придумайте пароль", "Choose a password"],
  repeatPasswordHint: ["Введите пароль ещё раз", "Enter the password again"],
  passwordsDiffer: ["Пароли не совпадают.", "The passwords do not match."],
  passwordLength: ["Используйте от 12 символов и не более 1024 байт.", "Use at least 12 characters and at most 1,024 bytes."],
  passwordMinimum: ["Не менее 12 символов.", "At least 12 characters."],
  wrongPassword: ["Текущий пароль неверен.", "The current password is incorrect."],
  invalidInput: ["Проверьте заполненные поля.", "Check the information you entered."],
  rateLimited: ["Слишком много попыток. Повторите позже.", "Too many attempts. Try again later."],
  changeEmail: ["Сменить почту", "Change email"],
  emailChangeTitle: ["Смена почты", "Change email"],
  emailNote: ["Потребуется код со старой почты и подтверждение на новой. Если SMTP отключён, обратитесь к администратору.",
    "You’ll need a code from your old email and a confirmation link at your new email. If SMTP is disabled, contact your administrator."],
  emailChangeHelp: ["Адрес изменится после подтверждения по ссылке на новой почте.", "Your address will change after you follow the link sent to your new email."],
  mailOff: ["Почта не настроена. Обратитесь к администратору, чтобы изменить адрес.", "Mail is unavailable. Contact an administrator to change your address."],
  newEmail: ["Новая почта", "New email"],
  oldEmail: ["Текущая почта", "Current email"],
  requestCode: ["Получить код", "Get code"],
  oldCode: ["Код со старой почты", "Code from old email"],
  sixDigits: ["6 цифр", "6 digits"],
  oldCodeSent: ["Введите код, отправленный на текущую почту.", "Enter the code sent to your current email."],
  codeIncorrect: ["Код неверен. Осталось попыток", "Incorrect code. Attempts remaining"],
  challengeExpired: ["Код или запрос устарел. Запросите новый код.", "The code or request has expired. Request a new code."],
  sendEmailLink: ["Отправить подтверждение на новую почту", "Send confirmation to new email"],
  emailLinkSent: ["Откройте ссылку, отправленную на новую почту, чтобы подтвердить изменение.", "Open the link sent to your new email to confirm the change."],
  verifyEmail: ["Подтвердить новый адрес", "Confirm new email"],
  emailChanged: ["Адрес изменён. Войдите с новой почтой.", "Email changed. Sign in with your new address."],
  emailUnavailable: ["Этот адрес недоступен.", "This email address is unavailable."],
  emailInvalid: ["Введите действительный email.", "Enter a valid email address."],
  emailLinkInvalid: ["Ссылка недействительна или срок её действия истёк.", "This link is invalid or has expired."],
  recovery: ["Восстановить доступ", "Recover access"],
  recoveryHelp: ["Убедитесь, что адрес принадлежит сотруднику. Восстановление завершит его сеансы и выдаст одноразовую ссылку.", "Verify that the address belongs to this person. Recovery ends their sessions and issues a one-time link."],
  recoveryReady: ["Ссылка восстановления готова", "Recovery link ready"],
  recoveryPassword: ["Задайте новый пароль, чтобы восстановить доступ.", "Set a new password to recover access."],
  join: ["Присоединиться к команде", "Join the team"],
  createAccount: ["Создать аккаунт и войти", "Create account and sign in"],
  invitationEmail: ["Адрес из вашего приглашения.", "The address from your invitation."],
  invitationCaption: ["Ссылка одноразовая. После создания аккаунта вы сразу войдёте в Helpra Design.", "This link works once. You’ll sign in to Helpra Design as soon as your account is created."],
  invalidInvitation: ["Это приглашение недействительно. Запросите новую ссылку у администратора.", "This invitation is invalid. Ask your administrator for a new link."],
  publicLinkUnavailable: ["Сервис временно недоступен. Попробуйте ещё раз.", "The service is temporarily unavailable. Try again."],
  retryPublicLink: ["Повторить", "Try again"],
  signIn: ["Войти", "Sign in"],
} as const;

type Label = keyof typeof accountLabels;
export type AccountText = (key: Label) => string;
export const accountText = (language: Language): AccountText => key => accountLabels[key][language === "ru" ? 0 : 1];
export function useAccountText(): AccountText {
  return accountText(useWorkbenchLanguage().language);
}

export const permissionLabels: Record<ProjectPermission, readonly [string, string]> = {
  "projects.manage": ["Управление проектами", "Manage projects"],
  "canvas.edit": ["Холсты и макеты проекта", "Edit canvas"],
  "comments.read": ["Чтение комментариев", "Read comments"],
  "comments.write": ["Комментарии к макетам", "Write comments"],
  "drawing.annotate": ["Рисование на макете", "Draw annotations"],
  "approvals.set_status": ["Смена статуса макета", "Set approval status"],
  "design_systems.manage": ["Дизайн-системы", "Manage design systems"],
};

const presetLabels: Record<string, string> = { designer: "Designer", client: "Client", developer: "Developer" };
export function roleName(role: ExternalRole, language: Language): string {
  return language === "en" && role.isSystem ? presetLabels[role.roleId] ?? role.name : role.name;
}

const deliveryLabels: Record<Invitation["delivery"], Label> = {
  link: "deliveryLink", unavailable: "deliveryUnavailable", queued: "deliveryQueued", retrying: "deliveryRetrying", sent: "deliverySent", failed: "deliveryFailed",
};
export function deliveryText(invitation: Invitation, text: AccountText): string {
  const state = text(deliveryLabels[invitation.delivery]);
  switch (invitation.deliveryError) {
    case undefined:
    case "delivery_failed":
    case "delivery_retry": return state;
    case "transport_changed": return `${state} · ${text("deliveryTransportChanged")}`;
    case "expired": return `${state} · ${text("deliveryExpired")}`;
    case "invalid_payload": return `${state} · ${text("integrationCipher")}`;
    default: return `${state} · ${accountError(new ExternalAuthError(invitation.deliveryError), text)}`;
  }
}

export function accountError(error: unknown, text: AccountText, fallback?: string): string {
  if (error instanceof ExternalAuthError) {
    switch (error.code) {
      case "public_link_unavailable": return text("publicLinkUnavailable");
      case "invalid_invitation": return text("invalidInvitation");
      case "invalid_email_link": return text("emailLinkInvalid");
      case "invalid_email_challenge": return text("challengeExpired");
      case "invalid_input": return text("invalidInput");
      case "invalid_email": return text("emailInvalid");
      case "invalid_password": return text("passwordLength");
      case "wrong_current_password": return text("wrongPassword");
      case "mail_disabled": return text("mailOff");
      case "external_account_key_unavailable": return text("integrationKey");
      case "invitation_mail_unavailable": return text("inviteMailOff");
      case "email_conflict": case "invitation_conflict": return text("emailUnavailable");
      case "resource_limit": return text("rateLimited");
      case "last_admin_conflict": return text("lastAdmin");
      case "git_credentials": return text("gitCredentials");
      case "git_permission": return text("gitPermissions");
      case "git_rate_limited": return text("gitRateLimited");
      case "git_unverified": return text("gitVerifiedNeeded");
      case "git_secret_required": return text("gitSecretRequired");
      case "git_target_not_found": return text("gitTargetMissing");
      case "git_profile_in_use_conflict": return text("gitProfileInUse");
      case "git_profile_label_conflict": return text("gitProfileDuplicate");
      case "git_branch_protected": return text("gitBranchProtected");
      case "git_read_only": return text("gitReadOnlyHelp");
      case gitlabTokenScopeRequired.code: return text("gitlabTokenScopeRequired");
      case "git_non_fast_forward_conflict": return text("gitRemoteMoved");
      case "git_baseline_conflict": return text("gitBaselineChanged");
      case "git_binding_conflict": return text("gitQueueBusy");
      case "git_source_reconciliation": case "git_source_unavailable": return text("gitRepairSource");
      case "git_source_paths": return text("gitUnsupportedPaths");
      case "git_import_budget": return text("gitImportBudget");
      case "git_unavailable": return text("gitBinaryUnavailable");
      case "git_push_rejected": return text("gitPushRejected");
      case "git_binding_overlap_conflict": return text("gitOverlap");
      case "integration_destination_blocked": return text("integrationDestination");
      case "integration_network_unavailable": return text("integrationNetwork");
      case "external_secret_invalid": return text("integrationCipher");
      case "smtp_credentials": return text("smtpAuthError");
      case "smtp_tls": return text("smtpTlsError");
      case "smtp_temporary_unavailable": return text("smtpTemporary");
      case "smtp_delivery_rejected": return text("smtpRejected");
      case "smtp_password_required": return text("smtpPasswordRequired");
      case "integration_conflict": return text("conflict");
      case "role_conflict": return text("roleConflict");
      case "account_conflict": case "membership_conflict": case "source_conflict": return text("conflict");
      case "unauthorized": case "forbidden": return text("sessionExpired");
    }
  }
  return fallback ?? text("failed");
}

const russianNumber = new Intl.PluralRules("ru");

export function projectCountText(count: number, language: Language, employees = false): string {
  if (language === "en") return `${count} ${employees ? (count === 1 ? "member" : "members") : (count === 1 ? "project" : "projects")}`;
  const noun = employees ? ["сотрудник", "сотрудника", "сотрудников"] : ["проект", "проекта", "проектов"];
  const form = russianNumber.select(count);
  return `${count} ${noun[form === "one" ? 0 : form === "few" ? 1 : 2]}`;
}
