import { Link } from "react-router";
import { Button } from "@/components/ui/button";

/**
 * Shown for unknown paths and databases that do not exist.
 *
 * @param props - Message that says what does not exist. Defaults to a message about the page.
 * @returns The message with a link to the database list.
 */
export function NotFoundPage({ message = "This page does not exist." }: { message?: string }) {
  return (
    <div className="flex flex-col items-center gap-4 py-24 text-center">
      <h1 className="text-2xl font-semibold tracking-tight">Not found</h1>
      <p className="text-muted-foreground">{message}</p>
      <Button asChild>
        <Link to="/">Go to databases</Link>
      </Button>
    </div>
  );
}
