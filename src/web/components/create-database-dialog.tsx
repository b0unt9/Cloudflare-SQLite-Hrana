import { PlusIcon } from "lucide-react";
import { useState } from "react";
import { useNavigate } from "react-router";
import { ErrorAlert } from "@/components/feedback";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useAction } from "@/hooks/use-action";
import { createDatabase, LOCATIONS, type LocationHint } from "@/lib/api";

const AUTOMATIC = "automatic";

/**
 * Button and dialog to create a database. Opens the new database afterwards.
 *
 * @returns The button together with its dialog.
 */
export function CreateDatabaseDialog() {
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [location, setLocation] = useState(AUTOMATIC);
  const { isPending, error, run, reset } = useAction();

  const changeOpen = (next: boolean) => {
    if (isPending) return;
    setName("");
    setLocation(AUTOMATIC);
    reset();
    setOpen(next);
  };
  const submit = () =>
    run(async () => {
      const hint = location === AUTOMATIC ? null : (location as LocationHint);
      const uuid = await createDatabase(name, hint);
      await navigate(`/databases/${uuid}`);
    });

  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      <DialogTrigger asChild>
        <Button>
          <PlusIcon />
          Create Database
        </Button>
      </DialogTrigger>
      <DialogContent>
        <form
          className="grid gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <DialogHeader>
            <DialogTitle>Create Database</DialogTitle>
            <DialogDescription>
              Each database is a separate SQLite database in its own Durable Object.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-2">
            <Label htmlFor="database-name">Name</Label>
            <Input
              id="database-name"
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="my-database"
              autoComplete="off"
              required
            />
          </div>
          <div className="grid gap-2">
            <Label htmlFor="database-location">Location</Label>
            <Select value={location} onValueChange={setLocation}>
              <SelectTrigger id="database-location" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={AUTOMATIC}>Automatic (near you)</SelectItem>
                {Object.entries(LOCATIONS).map(([hint, label]) => (
                  <SelectItem key={hint} value={hint}>
                    {label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <p className="text-xs text-muted-foreground">
              Cloudflare treats the location as a hint. It cannot be changed later.
            </p>
          </div>
          <ErrorAlert error={error} />
          <DialogFooter>
            <Button type="submit" disabled={isPending || name.trim() === ""}>
              {isPending ? "Creating..." : "Create Database"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
