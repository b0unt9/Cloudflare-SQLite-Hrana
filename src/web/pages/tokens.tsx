import { PageHeader } from "@/components/layout";
import { TokenManager } from "@/components/token-manager";

/**
 * API keys of all databases.
 *
 * @returns The page at `/dashboard/tokens`.
 */
export function TokensPage() {
  return (
    <>
      <PageHeader title="API Keys" description="Keys that grant access to your databases" />
      <TokenManager />
    </>
  );
}
