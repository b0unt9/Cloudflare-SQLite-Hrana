import { Outlet, useLocation, useNavigate, useOutletContext, useParams } from "react-router";
import { ErrorAlert } from "@/components/feedback";
import { PageHeader } from "@/components/layout";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useQuery } from "@/hooks/use-query";
import { DATABASE_QUERY, type Database } from "@/lib/api";
import { NotFoundPage } from "@/pages/not-found";

interface DatabaseContext {
  readonly database: Database;
  readonly isLoading: boolean;
  /** Loads the database again, including its current size. */
  readonly reload: () => void;
}

/**
 * Returns the database of the surrounding {@link DatabasePage}.
 *
 * @returns The loaded database, whether it is being refreshed, and a function to reload it.
 */
export const useDatabase = () => useOutletContext<DatabaseContext>();

/** Lets a mouse wheel scroll an element sideways, since its scrollbar is hidden. */
function scrollSidewaysWithWheel(element: HTMLElement | null) {
  if (element === null) return;
  const onWheel = (event: WheelEvent) => {
    // Touchpads and Shift + wheel already scroll sideways, and Ctrl + wheel zooms.
    if (event.deltaX !== 0 || event.shiftKey || event.ctrlKey) return;
    const previous = element.scrollLeft;
    element.scrollLeft += event.deltaY;
    // At either end, the wheel scrolls the page as usual.
    if (element.scrollLeft !== previous) event.preventDefault();
  };
  // React registers wheel listeners as passive, which cannot prevent the page from scrolling.
  element.addEventListener("wheel", onWheel, { passive: false });
  return () => element.removeEventListener("wheel", onWheel);
}

/**
 * Header and tabs around the pages of one database.
 *
 * @returns The header, tabs and active tab, or the not found page if the database does not exist.
 */
export function DatabasePage() {
  const { uuid = "" } = useParams();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const { data, error, isLoading, reload } = useQuery<{ database: Database | null }>(
    DATABASE_QUERY,
    { uuid },
  );

  if (data?.database === null) return <NotFoundPage message="This database does not exist." />;
  // Data of the previous database must not be shown while the next one is loading.
  const database = data?.database?.uuid === uuid ? data.database : undefined;
  const base = `/databases/${uuid}`;
  const activeTab = pathname.replace(/\/$/, "").slice(base.length + 1) || "overview";

  return (
    <>
      <PageHeader
        title={database?.name ?? "Database"}
        description={<span className="font-mono text-xs">{uuid}</span>}
      />
      <Tabs
        ref={scrollSidewaysWithWheel}
        value={activeTab}
        onValueChange={(tab) => navigate(tab === "overview" ? base : `${base}/${tab}`)}
        className="overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        <TabsList>
          <TabsTrigger value="overview">Overview</TabsTrigger>
          <TabsTrigger value="tokens">API Keys</TabsTrigger>
          <TabsTrigger value="pitr">Point-in-Time Recovery</TabsTrigger>
          <TabsTrigger value="studio" disabled>
            Data Studio (Coming Soon)
          </TabsTrigger>
        </TabsList>
      </Tabs>
      <ErrorAlert error={error} onRetry={reload} />
      {database ? (
        <Outlet context={{ database, isLoading, reload } satisfies DatabaseContext} />
      ) : (
        isLoading && <Skeleton className="h-64 w-full" />
      )}
    </>
  );
}
