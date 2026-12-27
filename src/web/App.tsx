import { lazy, Suspense } from "react";
import { BrowserRouter, Route, Routes } from "react-router";
import { Layout } from "@/components/layout";
import { ThemeProvider } from "@/components/theme-provider";
import { Skeleton } from "@/components/ui/skeleton";
import { DatabasePage } from "@/pages/database";
import { DatabaseOverview } from "@/pages/database-overview";
import { DatabaseRestore } from "@/pages/database-restore";
import { DatabaseTokens } from "@/pages/database-tokens";
import { NotFoundPage } from "@/pages/not-found";
import { OverviewPage } from "@/pages/overview";
import { TokensPage } from "@/pages/tokens";

// Loaded on demand, because the Markdown renderer adds more than a third to the main bundle.
const DocsPage = lazy(async () => ({ default: (await import("@/pages/docs")).DocsPage }));

/**
 * Root component of the management dashboard.
 *
 * @returns The routes below `/dashboard`, wrapped in the theme provider.
 */
export function App() {
  return (
    <ThemeProvider>
      <BrowserRouter basename="/dashboard">
        <Routes>
          <Route element={<Layout />}>
            <Route index element={<OverviewPage />} />
            <Route path="tokens" element={<TokensPage />} />
            <Route
              path="docs"
              element={
                <Suspense fallback={<Skeleton className="h-64 w-full" />}>
                  <DocsPage />
                </Suspense>
              }
            />
            <Route path="databases/:uuid" element={<DatabasePage />}>
              <Route index element={<DatabaseOverview />} />
              <Route path="tokens" element={<DatabaseTokens />} />
              <Route path="pitr" element={<DatabaseRestore />} />
              <Route path="*" element={<NotFoundPage />} />
            </Route>
            <Route path="*" element={<NotFoundPage />} />
          </Route>
        </Routes>
      </BrowserRouter>
    </ThemeProvider>
  );
}
