import { ExternalAuthError } from "./api.js";

export const externalCopy = {
  ru: {
    heading: "Вход в Helpra Design", workspace: "Пространство команды",
    password: "Пароль", placeholder: "Введите пароль", signIn: "Войти", signingIn: "Вход…",
    invite: "Доступ только по приглашению администратора",
    retry: "Повторить", signOut: "Выйти", admin: "Администратор", member: "Участник",
    invalidCredentials: "Неверный email или пароль.", invalidFields: "Проверьте email и пароль.",
    invalidDestination: "Запрошенная страница недоступна. Повторите вход, чтобы открыть рабочую среду.",
    expiredRequest: "Запрос устарел. Повторите действие.", error: "Не удалось связаться с Helpra Design. Повторите попытку.",
    rateLimited: (seconds: number) => `Слишком много попыток. Повторите через ${seconds} сек.`,
  },
  en: {
    heading: "Sign in to Helpra Design", workspace: "Team workspace",
    password: "Password", placeholder: "Enter your password", signIn: "Sign in", signingIn: "Signing in…",
    invite: "Access is by administrator invitation only",
    retry: "Try again", signOut: "Sign out", admin: "Admin", member: "Member",
    invalidCredentials: "Email or password is incorrect.", invalidFields: "Check your email and password.",
    invalidDestination: "The requested page is unavailable. Sign in again to open your workspace.",
    expiredRequest: "The request has expired. Try again.", error: "Could not reach Helpra Design. Try again.",
    rateLimited: (seconds: number) => `Too many attempts. Try again in ${seconds} seconds.`,
  },
};

export function authFeedback(error: unknown, copy: (typeof externalCopy)[keyof typeof externalCopy]): string {
  if (error instanceof ExternalAuthError) {
    switch (error.code) {
      case "unauthorized": return copy.invalidCredentials;
      case "invalid_input": return copy.invalidFields;
      case "invalid_return_path": return copy.invalidDestination;
      case "forbidden": return copy.expiredRequest;
      case "resource_limit": return copy.rateLimited(error.retryAfter ?? 1);
    }
  }
  return copy.error;
}
