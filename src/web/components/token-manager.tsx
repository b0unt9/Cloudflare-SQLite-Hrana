import { CornerDownRightIcon, PlusIcon, SearchIcon } from "lucide-react";
import { useState } from "react";
import { Link } from "react-router";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { ALL_DATABASES, DatabaseSelect } from "@/components/database-select";
import { ErrorAlert, WarningAlert } from "@/components/feedback";
import { PAGE_SIZE, Pagination } from "@/components/pagination";
import { CreateTokenDialog, RotateTokenDialog } from "@/components/token-dialogs";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { useQuery } from "@/hooks/use-query";
import {
  type ApiToken,
  type ApiTokenStatus,
  type Page,
  revokeApiToken,
  TOKEN_STATUSES,
  TOKENS_QUERY,
} from "@/lib/api";
import { formatDateTime } from "@/lib/format";

const ALL = "all";

const STATUS_CLASSES: Record<ApiTokenStatus, string> = {
  ACTIVE: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400",
  ROTATING: "bg-amber-500/15 text-amber-700 dark:text-amber-400",
  REVOKED: "bg-destructive/10 text-destructive",
  EXPIRED: "bg-muted text-muted-foreground",
};

/** Link to the other token of a rotation, which searches for its ID. */
function LineageLink({
  label,
  jti,
  onSelect,
}: {
  label: string;
  jti: string;
  onSelect: (jti: string) => void;
}) {
  return (
    <button
      type="button"
      onClick={() => onSelect(jti)}
      title={jti}
      className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground hover:underline"
    >
      <CornerDownRightIcon className="size-3" aria-hidden />
      {label} {jti.slice(0, 8)}
    </button>
  );
}

function TokenRow({
  token,
  showDatabase,
  onSearch,
  onRotate,
  onRevoke,
}: {
  token: ApiToken;
  showDatabase: boolean;
  onSearch: (jti: string) => void;
  onRotate: () => void;
  onRevoke: () => void;
}) {
  const isUsable = token.status === "ACTIVE" || token.status === "ROTATING";
  return (
    <TableRow>
      <TableCell>
        <div className="flex flex-col items-start gap-0.5">
          <span className="font-medium">{token.name}</span>
          <code className="font-mono text-xs text-muted-foreground" title={token.jti}>
            {token.jti.slice(0, 8)}
          </code>
          {token.replacesJti && (
            <LineageLink label="Replaces" jti={token.replacesJti} onSelect={onSearch} />
          )}
          {token.replacedByJti && (
            <LineageLink label="Replaced by" jti={token.replacedByJti} onSelect={onSearch} />
          )}
        </div>
      </TableCell>
      {showDatabase && (
        <TableCell>
          <Badge variant="outline" asChild>
            <Link to={`/databases/${token.databaseUuid}`}>{token.databaseName}</Link>
          </Badge>
        </TableCell>
      )}
      <TableCell>
        <Badge variant="secondary" title={token.rw ? "Read and write" : "Read only"}>
          {token.rw ? "RW" : "RO"}
        </Badge>
      </TableCell>
      <TableCell>
        <Badge className={STATUS_CLASSES[token.status]}>{TOKEN_STATUSES[token.status]}</Badge>
      </TableCell>
      <TableCell className="text-muted-foreground">
        {token.expiresAt === null ? "Never" : formatDateTime(token.expiresAt)}
      </TableCell>
      <TableCell className="text-muted-foreground">{formatDateTime(token.createdAt)}</TableCell>
      <TableCell>
        <div className="flex justify-end gap-2">
          {token.status === "ACTIVE" && (
            <Button variant="outline" size="sm" onClick={onRotate}>
              Rotate
            </Button>
          )}
          {/* A revoked token can be revoked again to close connections that were missed before. */}
          {(isUsable || token.status === "REVOKED") && (
            <Button variant={isUsable ? "destructive" : "ghost"} size="sm" onClick={onRevoke}>
              {isUsable ? "Revoke" : "Revoke again"}
            </Button>
          )}
        </div>
      </TableCell>
    </TableRow>
  );
}

type OpenDialog =
  { type: "create" } | { type: "rotate"; token: ApiToken } | { type: "revoke"; token: ApiToken };

/**
 * Lists, creates, rotates and revokes the tokens of one database, or of all databases.
 *
 * @param props - UUID of the only database to show. Without it, tokens of all databases are listed.
 * @returns The filters, the table and the open dialog.
 */
export function TokenManager({ databaseUuid }: { databaseUuid?: string }) {
  const [search, setSearch] = useState("");
  const [database, setDatabase] = useState(ALL_DATABASES);
  const [permission, setPermission] = useState(ALL);
  const [status, setStatus] = useState(ALL);
  const [offset, setOffset] = useState(0);
  const [dialog, setDialog] = useState<OpenDialog>();
  const [warning, setWarning] = useState<string | null>(null);

  const selectedDatabase = databaseUuid ?? (database === ALL_DATABASES ? null : database);
  const { data, error, isLoading, reload } = useQuery<{ apiTokens: Page<ApiToken> }>(TOKENS_QUERY, {
    filter: {
      search: useDebouncedValue(search),
      databaseUuid: selectedDatabase,
      rw: permission === ALL ? null : permission === "rw",
      status: status === ALL ? null : status,
    },
    limit: PAGE_SIZE,
    offset,
  });
  const tokens = data?.apiTokens;
  const showDatabase = databaseUuid === undefined;
  const columnCount = showDatabase ? 7 : 6;

  /** Wraps a filter so that changing it returns to the first page. */
  const filterWith = (setFilter: (value: string) => void) => (value: string) => {
    setFilter(value);
    setOffset(0);
  };
  const changeSearch = filterWith(setSearch);
  /** Shows the other token of a rotation, even if the current filters exclude it. */
  const findToken = (jti: string) => {
    setPermission(ALL);
    setStatus(ALL);
    setDatabase(ALL_DATABASES);
    changeSearch(jti);
  };

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-end gap-2">
        <div className="relative min-w-52 flex-1">
          <SearchIcon
            className="absolute top-2 left-2.5 size-4 text-muted-foreground"
            aria-hidden
          />
          <Input
            type="search"
            value={search}
            onChange={(event) => changeSearch(event.target.value)}
            placeholder="Search by name or key ID..."
            aria-label="Search API keys"
            className="pl-8"
          />
        </div>
        {showDatabase && (
          <div className="w-44">
            <DatabaseSelect value={database} onChange={filterWith(setDatabase)} includeAll />
          </div>
        )}
        <Select value={permission} onValueChange={filterWith(setPermission)}>
          <SelectTrigger className="w-40" aria-label="Permission">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL}>All permissions</SelectItem>
            <SelectItem value="rw">Read and write</SelectItem>
            <SelectItem value="ro">Read only</SelectItem>
          </SelectContent>
        </Select>
        <Select value={status} onValueChange={filterWith(setStatus)}>
          <SelectTrigger className="w-52" aria-label="Status">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL}>All statuses</SelectItem>
            {Object.entries(TOKEN_STATUSES).map(([value, label]) => (
              <SelectItem key={value} value={value}>
                {label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Button onClick={() => setDialog({ type: "create" })}>
          <PlusIcon />
          Create API Key
        </Button>
      </div>

      <ErrorAlert error={error} onRetry={reload} />
      <WarningAlert message={warning} />

      <div className="rounded-lg border" aria-busy={isLoading}>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Name</TableHead>
              {showDatabase && <TableHead>Database</TableHead>}
              <TableHead>Permission</TableHead>
              <TableHead>Status</TableHead>
              <TableHead>Expires</TableHead>
              <TableHead>Created</TableHead>
              <TableHead className="text-right">Actions</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {tokens === undefined && isLoading && (
              <TableRow>
                <TableCell colSpan={columnCount}>
                  <Skeleton className="h-10 w-full" />
                </TableCell>
              </TableRow>
            )}
            {tokens?.items.length === 0 && (
              <TableRow>
                <TableCell colSpan={columnCount} className="h-24 text-center text-muted-foreground">
                  No API keys found
                </TableCell>
              </TableRow>
            )}
            {tokens?.items.map((token) => (
              <TokenRow
                key={token.jti}
                token={token}
                showDatabase={showDatabase}
                onSearch={findToken}
                onRotate={() => setDialog({ type: "rotate", token })}
                onRevoke={() => setDialog({ type: "revoke", token })}
              />
            ))}
          </TableBody>
        </Table>
      </div>
      <Pagination offset={offset} totalCount={tokens?.totalCount ?? 0} onChange={setOffset} />

      {dialog?.type === "create" && (
        <CreateTokenDialog
          {...(databaseUuid === undefined ? {} : { databaseUuid })}
          onClose={() => setDialog(undefined)}
          onCreated={reload}
        />
      )}
      {dialog?.type === "rotate" && (
        <RotateTokenDialog
          token={dialog.token}
          onClose={() => setDialog(undefined)}
          onRotated={reload}
        />
      )}
      {dialog?.type === "revoke" && (
        <ConfirmDialog
          open
          onOpenChange={() => setDialog(undefined)}
          title="Revoke API Key"
          description={`"${dialog.token.name}" stops working immediately, and all of its open connections are closed. This cannot be undone.`}
          actionLabel="Revoke API Key"
          onConfirm={async () => {
            setWarning(await revokeApiToken(dialog.token.jti));
            reload();
          }}
        />
      )}
    </div>
  );
}
