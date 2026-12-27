import { createContext, type ReactNode, useContext, useEffect, useMemo, useState } from "react";

/** Color theme. `system` follows the setting of the operating system. */
export type Theme = "light" | "dark" | "system";

const STORAGE_KEY = "hrana-dashboard-theme";
const darkScheme = window.matchMedia("(prefers-color-scheme: dark)");

function readStoredTheme(): Theme {
  const stored = localStorage.getItem(STORAGE_KEY);
  return stored === "light" || stored === "dark" ? stored : "system";
}

function applyTheme(theme: Theme): void {
  const isDark = theme === "dark" || (theme === "system" && darkScheme.matches);
  document.documentElement.classList.toggle("dark", isDark);
  document.documentElement.style.colorScheme = isDark ? "dark" : "light";
}

// Applying the theme before React renders avoids a flash of the wrong colors.
applyTheme(readStoredTheme());

const ThemeContext = createContext<{ theme: Theme; setTheme: (theme: Theme) => void } | null>(null);

/**
 * Provides the color theme, remembers it, and follows the system unless the user chose one.
 *
 * @param props - Components that can call {@link useTheme}.
 * @returns The children inside the theme context.
 */
export function ThemeProvider({ children }: { children: ReactNode }) {
  const [theme, setTheme] = useState(readStoredTheme);

  useEffect(() => {
    applyTheme(theme);
    if (theme !== "system") {
      localStorage.setItem(STORAGE_KEY, theme);
      return;
    }
    localStorage.removeItem(STORAGE_KEY);
    const update = () => applyTheme("system");
    darkScheme.addEventListener("change", update);
    return () => darkScheme.removeEventListener("change", update);
  }, [theme]);

  const value = useMemo(() => ({ theme, setTheme }), [theme]);
  return <ThemeContext value={value}>{children}</ThemeContext>;
}

/**
 * Returns the color theme and a function to change it.
 *
 * @returns The chosen theme, which can be `system`, and its setter.
 * @throws Error if there is no surrounding {@link ThemeProvider}.
 */
export function useTheme() {
  const context = useContext(ThemeContext);
  if (context === null) throw new Error("useTheme() must be used inside a ThemeProvider");
  return context;
}
