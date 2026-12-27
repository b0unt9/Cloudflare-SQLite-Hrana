import { RefreshCwIcon } from "lucide-react";
import { useState } from "react";
import { useNavigate } from "react-router";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { CopyButton, CopyField } from "@/components/copy";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { deleteDatabase, LOCATIONS, resetDatabase } from "@/lib/api";
import { formatBytes, formatDateTime } from "@/lib/format";
import { cn } from "@/lib/utils";
import { useDatabase } from "@/pages/database";

/** Stands for the API key in WebSocket URLs, because the dashboard cannot retrieve existing keys. */
const TOKEN_PLACEHOLDER = "<YOUR_API_TOKEN>";

const createSnippet = (options: string) => `import { createClient } from "@libsql/client";

const client = createClient({
${options}
});

const { rows } = await client.execute("SELECT 1 AS one");`;

function Snippet({ title, code }: { title: string; code: string }) {
  return (
    <div className="grid min-w-0 gap-1.5">
      <div className="flex items-center justify-between">
        <div className="text-sm font-medium">{title}</div>
        <CopyButton value={code} label={`example for ${title}`} />
      </div>
      <pre className="overflow-x-auto rounded-md border bg-muted/50 p-3 font-mono text-xs">
        {code}
      </pre>
    </div>
  );
}

/**
 * Properties, connection details and destructive operations of a database.
 *
 * @returns The overview tab, which must be rendered inside a `DatabasePage`.
 */
export function DatabaseOverview() {
  const navigate = useNavigate();
  const { database, isLoading, reload } = useDatabase();
  const [dialog, setDialog] = useState<"reset" | "delete">();
  const closeDialog = () => setDialog(undefined);

  const { origin, protocol, host } = window.location;
  const webSocketUrl = `${protocol === "https:" ? "wss" : "ws"}://${host}/${TOKEN_PLACEHOLDER}`;
  const properties = [
    ["Storage size", formatBytes(database.sizeBytes)],
    ["Location", database.locationHint ? LOCATIONS[database.locationHint] : "Automatic"],
    ["Active API keys", String(database.usableApiTokenCount)],
    ["Created", formatDateTime(database.createdAt)],
  ];

  return (
    <div className="grid gap-6">
      <Card>
        <CardHeader>
          <CardTitle>Details</CardTitle>
          <CardAction>
            <Button variant="outline" size="sm" onClick={reload} disabled={isLoading}>
              <RefreshCwIcon className={cn(isLoading && "animate-spin")} />
              Refresh
            </Button>
          </CardAction>
        </CardHeader>
        <CardContent>
          <dl className="grid grid-cols-2 gap-4 sm:grid-cols-4">
            {properties.map(([label, value]) => (
              <div key={label}>
                <dt className="text-xs text-muted-foreground">{label}</dt>
                <dd className="mt-1 font-medium">{value}</dd>
              </div>
            ))}
          </dl>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Connect</CardTitle>
          <CardDescription>
            The API key determines the database. Over HTTP, pass it as authToken. Over WebSocket, it
            is part of the URL, so keep the whole URL secret.
          </CardDescription>
        </CardHeader>
        <CardContent className="grid gap-4">
          <CopyField label="HTTP URL" value={origin} />
          <CopyField label="WebSocket URL" value={webSocketUrl} />
          <Snippet
            title="@libsql/client over HTTP"
            code={createSnippet(`  url: "${origin}",\n  authToken: process.env.DATABASE_TOKEN,`)}
          />
          <Snippet
            title="@libsql/client over WebSocket"
            code={createSnippet(`  url: "${webSocketUrl}",`)}
          />
        </CardContent>
      </Card>

      <Card className="ring-destructive/40">
        <CardHeader>
          <CardTitle>Danger zone</CardTitle>
          <CardDescription>These operations disconnect all database clients.</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-wrap gap-2">
          <Button variant="destructive" onClick={() => setDialog("reset")}>
            Reset Database
          </Button>
          <Button variant="destructive" onClick={() => setDialog("delete")}>
            Delete Database
          </Button>
        </CardContent>
      </Card>

      <ConfirmDialog
        open={dialog === "reset"}
        onOpenChange={closeDialog}
        title="Reset Database"
        description="This deletes all tables and data. The database and its API keys remain."
        actionLabel="Reset Database"
        confirmationText={database.name}
        onConfirm={async () => {
          await resetDatabase(database.uuid);
          reload();
        }}
      />
      <ConfirmDialog
        open={dialog === "delete"}
        onOpenChange={closeDialog}
        title="Delete Database"
        description="This permanently deletes the database, all of its data and its API keys."
        actionLabel="Delete Database"
        confirmationText={database.name}
        onConfirm={async () => {
          const warning = await deleteDatabase(database.uuid);
          await navigate("/", { replace: true, state: { warning } });
        }}
      />
    </div>
  );
}
