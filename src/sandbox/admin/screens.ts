export const sandboxAdminPageId = "admin";

export const adminScreens = [
  { id: "login", name: "A01 · Login", height: 900 },
  { id: "people", name: "A03 · People", height: 1000 },
  { id: "projects", name: "A04 · Project access", height: 1000 },
  { id: "integrations", name: "A05 · Git & email", height: 1000 },
  { id: "profile", name: "A07 · Profile", height: 1000 },
  { id: "tokens", name: "A09 · Access tokens", height: 1000 },
  { id: "roles", name: "A10 · Roles", height: 1000 },
] as const;
export type AdminScreen = (typeof adminScreens)[number]["id"];

export function adminScreen(value: string | null): AdminScreen | undefined {
  return adminScreens.find(screen => screen.id === value)?.id;
}

export function adminScreenSource(id: AdminScreen): string {
  return `src/screens/admin/${id}.html`;
}

export function adminScreenFromSource(path: string): AdminScreen | undefined {
  return adminScreens.find(screen => adminScreenSource(screen.id) === path)?.id;
}
