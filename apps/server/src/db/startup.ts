import { DatabaseQuotaError, type TaskRepository } from "./repository.ts";

// Only retry an explicit quota rejection. Credentials, schema and configuration
// errors still need to fail the deployment immediately.
export async function connectForStartup(
  connect: () => Promise<TaskRepository>,
  wait: (delayMs: number) => Promise<void>,
): Promise<TaskRepository> {
  let delayMs = 30_000;
  for (;;) {
    try {
      return await connect();
    } catch (error) {
      if (!(error instanceof DatabaseQuotaError)) throw error;
      console.warn(`[db] ${error.message} Retrying in ${delayMs / 1000}s.`);
      await wait(delayMs);
      delayMs = Math.min(delayMs * 2, 300_000);
    }
  }
}
