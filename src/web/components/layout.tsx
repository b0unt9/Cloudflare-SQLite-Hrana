import { DatabaseIcon, MonitorIcon, MoonIcon, SunIcon } from "lucide-react";
import { NavLink, Outlet } from "react-router";
import { type Theme, useTheme } from "@/components/theme-provider";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";

const THEMES = [
  { value: "light", label: "Light", icon: SunIcon },
  { value: "dark", label: "Dark", icon: MoonIcon },
  { value: "system", label: "System", icon: MonitorIcon },
] as const;

function ThemeMenu() {
  const { theme, setTheme } = useTheme();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="icon" aria-label="Change theme">
          <SunIcon className="dark:hidden" />
          <MoonIcon className="hidden dark:block" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuRadioGroup value={theme} onValueChange={(value) => setTheme(value as Theme)}>
          {THEMES.map(({ value, label, icon: Icon }) => (
            <DropdownMenuRadioItem key={value} value={value}>
              <Icon />
              {label}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function NavigationLink({ to, children }: { to: string; children: string }) {
  return (
    <NavLink
      to={to}
      end={to === "/"}
      className={({ isActive }) =>
        cn(
          "rounded-md px-2.5 py-1.5 text-sm font-medium transition-colors hover:text-foreground",
          isActive ? "bg-muted text-foreground" : "text-muted-foreground",
        )
      }
    >
      {children}
    </NavLink>
  );
}

/**
 * Frame with the main navigation around every page.
 *
 * @returns The header with the page of the current route below it.
 */
export function Layout() {
  return (
    <div className="min-h-svh">
      <header className="sticky top-0 z-40 border-b bg-background/90 backdrop-blur">
        <div className="mx-auto flex h-14 max-w-6xl items-center gap-2 px-4 sm:gap-4 sm:px-6">
          <div className="flex items-center gap-2 font-semibold">
            <DatabaseIcon className="size-5" aria-hidden />
            <span className="hidden sm:inline">Hrana Dashboard</span>
          </div>
          <nav className="flex flex-1 items-center gap-1" aria-label="Main">
            <NavigationLink to="/">Databases</NavigationLink>
            <NavigationLink to="/tokens">API Keys</NavigationLink>
            <NavigationLink to="/docs">Docs</NavigationLink>
          </nav>
          <ThemeMenu />
        </div>
      </header>
      <main className="mx-auto flex max-w-6xl flex-col gap-6 px-4 py-8 sm:px-6">
        <Outlet />
      </main>
    </div>
  );
}

/**
 * Title of a page with optional actions next to it.
 *
 * @param props - Title, optional description, and actions as children.
 * @returns The header, which wraps its actions onto a new line on narrow screens.
 */
export function PageHeader({
  title,
  description,
  children,
}: {
  title: string;
  description?: React.ReactNode;
  children?: React.ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-start justify-between gap-4">
      <div className="min-w-0">
        <h1 className="truncate text-2xl font-semibold tracking-tight">{title}</h1>
        {description && <div className="mt-1 text-sm text-muted-foreground">{description}</div>}
      </div>
      {children && <div className="flex items-center gap-2">{children}</div>}
    </div>
  );
}
