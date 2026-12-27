import { CircleAlertIcon, RotateCwIcon, TriangleAlertIcon } from "lucide-react";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";

/**
 * Shows an error, with a button to try again if that is possible.
 *
 * @param props - Error to show, and a handler that enables the retry button.
 * @returns The alert, or `null` without an error.
 */
export function ErrorAlert({ error, onRetry }: { error: Error | undefined; onRetry?: () => void }) {
  if (error === undefined) return null;
  return (
    <Alert variant="destructive">
      <CircleAlertIcon />
      <AlertTitle>Something went wrong</AlertTitle>
      <AlertDescription>{error.message}</AlertDescription>
      {onRetry && (
        <AlertAction>
          <Button variant="outline" size="sm" onClick={onRetry}>
            <RotateCwIcon />
            Retry
          </Button>
        </AlertAction>
      )}
    </Alert>
  );
}

/**
 * Shows a warning about an operation that succeeded only in part.
 *
 * @param props - Warning from the management API.
 * @returns The alert, or `null` without a message.
 */
export function WarningAlert({ message }: { message: string | null | undefined }) {
  if (!message) return null;
  return (
    <Alert className="border-amber-500/50 text-amber-700 dark:text-amber-400">
      <TriangleAlertIcon />
      <AlertTitle>Attention required</AlertTitle>
      <AlertDescription className="text-current">{message}</AlertDescription>
    </Alert>
  );
}
