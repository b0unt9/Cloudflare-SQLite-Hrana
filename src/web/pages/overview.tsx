import { DatabaseIcon, HardDriveIcon, KeyRoundIcon, RefreshCwIcon, SearchIcon } from "lucide-react";
import { useState } from "react";
import { Link, useLocation } from "react-router";
import { CreateDatabaseDialog } from "@/components/create-database-dialog";
import { ErrorAlert, WarningAlert } from "@/components/feedback";
import { PageHeader } from "@/components/layout";
import { PAGE_SIZE, Pagination } from "@/components/pagination";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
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
import { LOCATIONS, OVERVIEW_QUERY, type OverviewData } from "@/lib/api";
import { formatBytes, formatDateTime } from "@/lib/format";
import { cn } from "@/lib/utils";

/**
 * Fleet summary and the searchable list of databases.
 *
 * @returns The page at `/dashboard`, including the button to create a database.
 */
export function OverviewPage() {
  // Deleting a database navigates here and passes on its warning, if there is one.
  const { warning } = (useLocation().state ?? {}) as { warning?: string };
  const [search, setSearch] = useState("");
  const [offset, setOffset] = useState(0);
  const [refreshSizes, setRefreshSizes] = useState(false);
  const { data, error, isLoading, reload } = useQuery<OverviewData>(OVERVIEW_QUERY, {
    search: useDebouncedValue(search),
    limit: PAGE_SIZE,
    offset,
    refreshSizes,
  });
  const { summary, databases } = data ?? {};

  /** Shows a page with cached sizes, because reading current ones wakes every database on it. */
  const showPage = (next: number) => {
    setOffset(next);
    setRefreshSizes(false);
  };

  const metrics = [
    {
      label: "Total Databases",
      value: summary?.databaseCount.toLocaleString("en"),
      icon: DatabaseIcon,
    },
    {
      label: "Total Storage Size",
      value: summary && formatBytes(summary.totalSizeBytes),
      icon: HardDriveIcon,
    },
    {
      label: "Active API Keys",
      value: summary?.usableApiTokenCount.toLocaleString("en"),
      icon: KeyRoundIcon,
    },
  ];

  return (
    <>
      <PageHeader title="Databases" description="SQLite databases on Cloudflare Durable Objects">
        <CreateDatabaseDialog />
      </PageHeader>
      <WarningAlert message={warning} />
      <ErrorAlert error={error} onRetry={reload} />

      <section className="grid gap-4 sm:grid-cols-3" aria-label="Summary">
        {metrics.map(({ label, value, icon: Icon }) => (
          <Card key={label}>
            <CardHeader className="flex items-center justify-between">
              <CardTitle className="text-sm font-medium text-muted-foreground">{label}</CardTitle>
              <Icon className="size-4 text-muted-foreground" aria-hidden />
            </CardHeader>
            <CardContent className="text-2xl font-semibold tabular-nums">
              {value ?? (isLoading ? <Skeleton className="h-8 w-20" /> : "-")}
            </CardContent>
          </Card>
        ))}
      </section>

      <div className="flex items-center gap-2">
        <div className="relative flex-1 sm:max-w-sm">
          <SearchIcon
            className="absolute top-2 left-2.5 size-4 text-muted-foreground"
            aria-hidden
          />
          <Input
            type="search"
            value={search}
            onChange={(event) => {
              setSearch(event.target.value);
              showPage(0);
            }}
            placeholder="Search by name or UUID..."
            aria-label="Search databases"
            className="pl-8"
          />
        </div>
        <Button
          variant="outline"
          disabled={isLoading}
          onClick={() => {
            setRefreshSizes(true);
            reload();
          }}
        >
          <RefreshCwIcon className={cn(isLoading && "animate-spin")} />
          Refresh sizes
        </Button>
      </div>

      <div className="rounded-lg border" aria-busy={isLoading}>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Name</TableHead>
              <TableHead>Location</TableHead>
              <TableHead className="text-right">Size</TableHead>
              <TableHead className="text-right">API Keys</TableHead>
              <TableHead>Created</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {databases === undefined && isLoading && (
              <TableRow>
                <TableCell colSpan={5}>
                  <Skeleton className="h-10 w-full" />
                </TableCell>
              </TableRow>
            )}
            {databases?.items.length === 0 && (
              <TableRow>
                <TableCell colSpan={5} className="h-24 text-center text-muted-foreground">
                  {summary?.databaseCount === 0
                    ? "Create your first database to get started"
                    : "No databases found"}
                </TableCell>
              </TableRow>
            )}
            {databases?.items.map((database) => (
              <TableRow key={database.uuid}>
                <TableCell>
                  <Link
                    to={`/databases/${database.uuid}`}
                    className="font-medium underline-offset-4 hover:underline"
                  >
                    {database.name}
                  </Link>
                  <div className="font-mono text-xs text-muted-foreground">{database.uuid}</div>
                </TableCell>
                <TableCell className="text-muted-foreground">
                  {database.locationHint ? LOCATIONS[database.locationHint] : "Automatic"}
                </TableCell>
                <TableCell className="text-right tabular-nums">
                  {formatBytes(database.sizeBytes)}
                </TableCell>
                <TableCell className="text-right tabular-nums">
                  {database.usableApiTokenCount}
                </TableCell>
                <TableCell className="text-muted-foreground">
                  {formatDateTime(database.createdAt)}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
      <Pagination offset={offset} totalCount={databases?.totalCount ?? 0} onChange={showPage} />
    </>
  );
}
