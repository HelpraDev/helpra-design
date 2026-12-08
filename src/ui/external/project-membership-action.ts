import { ExternalAuthError } from "./api.js";

export async function saveProjectMembership<T>(save: () => Promise<T>, refresh: () => void | Promise<void>): Promise<T> {
  try {
    return await save();
  } catch (error) {
    if (!(error instanceof ExternalAuthError) || error.code === "membership_conflict" ||
      error.status === 404 || error.status === 428 || (error.status ?? 0) >= 500) {
      // Revalidate reads without retrying the write or replacing its error.
      void Promise.resolve().then(refresh).catch(() => undefined);
    }
    throw error;
  }
}
