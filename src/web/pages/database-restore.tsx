import { CircleCheckIcon, HistoryIcon, Undo2Icon } from "lucide-react";
import { useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { CopyField } from "@/components/copy";
import { WarningAlert } from "@/components/feedback";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { type RestoreResult, restoreDatabase, undoRestore } from "@/lib/api";
import { formatDateTime, toLocalInputValue } from "@/lib/format";
import { useDatabase } from "@/pages/database";

const RETENTION_SECONDS = 30 * 86_400;

/**
 * Restores a database to an earlier state and undoes the most recent restore.
 *
 * @returns The recovery tab, which must be rendered inside a `DatabasePage`.
 */
export function DatabaseRestore() {
  const { database, reload } = useDatabase();
  const [mode, setMode] = useState("time");
  const [time, setTime] = useState("");
  const [bookmark, setBookmark] = useState("");
  const [dialog, setDialog] = useState<"restore" | "undo">();
  const [result, setResult] = useState<RestoreResult>();

  const now = Math.floor(Date.now() / 1000);
  // The input has minute precision, so round up to stay within the allowed range.
  const earliest = Math.max(database.createdAt, now - RETENTION_SECONDS) + 60;
  const timestamp = Math.floor(new Date(time).getTime() / 1000);
  const isTime = mode === "time";
  const isValid = isTime ? timestamp >= earliest - 60 && timestamp <= now : bookmark.trim() !== "";

  const finish = (restored: RestoreResult) => {
    setResult(restored);
    reload();
  };

  return (
    <div className="grid gap-6">
      {result && (
        <>
          <Alert>
            <CircleCheckIcon />
            <AlertTitle>The database was restored</AlertTitle>
            <AlertDescription>
              All clients were disconnected and can reconnect now.
            </AlertDescription>
          </Alert>
          <WarningAlert message={result.warning} />
          <CopyField label="Bookmark to undo this restore" value={result.undoBookmark} />
        </>
      )}
      <Card>
        <CardHeader>
          <CardTitle>Restore</CardTitle>
          <CardDescription>
            Returns the whole database to an earlier state within the last 30 days.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form
            className="flex flex-wrap items-end gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              if (isValid) setDialog("restore");
            }}
          >
            <div className="grid gap-2">
              <Label htmlFor="restore-mode">Restore to</Label>
              <Select value={mode} onValueChange={setMode}>
                <SelectTrigger id="restore-mode" className="w-44">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="time">Point in time</SelectItem>
                  <SelectItem value="bookmark">Bookmark</SelectItem>
                </SelectContent>
              </Select>
            </div>
            {isTime ? (
              <div className="grid gap-2">
                <Label htmlFor="restore-time">Date and time (your time zone)</Label>
                <Input
                  id="restore-time"
                  type="datetime-local"
                  value={time}
                  min={toLocalInputValue(earliest)}
                  max={toLocalInputValue(now)}
                  onChange={(event) => setTime(event.target.value)}
                  className="w-60"
                />
              </div>
            ) : (
              <div className="grid min-w-60 flex-1 gap-2">
                <Label htmlFor="restore-bookmark">Bookmark</Label>
                <Input
                  id="restore-bookmark"
                  value={bookmark}
                  onChange={(event) => setBookmark(event.target.value)}
                  autoComplete="off"
                  className="font-mono"
                />
              </div>
            )}
            <Button type="submit" variant="destructive" disabled={!isValid}>
              <HistoryIcon />
              Restore
            </Button>
          </form>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Undo Restore</CardTitle>
          <CardDescription>
            {database.lastUndoBookmark
              ? "Returns to the state right before the most recent restore. Changes made since then are lost."
              : "Available after the database has been restored."}
          </CardDescription>
        </CardHeader>
        <CardContent>
          <Button
            variant="outline"
            disabled={!database.lastUndoBookmark}
            onClick={() => setDialog("undo")}
          >
            <Undo2Icon />
            Undo Restore
          </Button>
        </CardContent>
      </Card>

      <ConfirmDialog
        open={dialog === "restore"}
        onOpenChange={() => setDialog(undefined)}
        title="Restore Database"
        description={`The database returns to ${isTime && isValid ? `its state at ${formatDateTime(timestamp)}` : "the state of the bookmark"}, and all clients are disconnected. You can undo this.`}
        actionLabel="Restore Database"
        confirmationText={database.name}
        onConfirm={async () => {
          const target = isTime ? { timestamp } : { bookmark: bookmark.trim() };
          finish(await restoreDatabase(database.uuid, target));
        }}
      />
      <ConfirmDialog
        open={dialog === "undo"}
        onOpenChange={() => setDialog(undefined)}
        title="Undo Restore"
        description="The database returns to its state right before the most recent restore, and all clients are disconnected."
        actionLabel="Undo Restore"
        onConfirm={async () => finish(await undoRestore(database.uuid))}
      />
    </div>
  );
}
