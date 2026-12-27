import { TokenManager } from "@/components/token-manager";
import { useDatabase } from "@/pages/database";

/**
 * API keys of a single database.
 *
 * @returns The API keys tab, which must be rendered inside a `DatabasePage`.
 */
export function DatabaseTokens() {
  const { database } = useDatabase();
  return <TokenManager databaseUuid={database.uuid} />;
}
