import { KeyRoundIcon } from "lucide-react";
import { useState } from "react";
import { CopyButton } from "@/components/copy";
import { DatabaseSelect } from "@/components/database-select";
import { ErrorAlert, WarningAlert } from "@/components/feedback";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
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
import { type ApiToken, type ApiTokenSecret, createApiToken, rotateApiToken } from "@/lib/api";

const LIFETIMES = [
  { value: "never", label: "Never" },
  { value: String(7 * 86_400), label: "7 days" },
  { value: String(30 * 86_400), label: "30 days" },
  { value: String(90 * 86_400), label: "90 days" },
  { value: String(365 * 86_400), label: "1 year" },
];

const GRACE_PERIODS = [
  { value: "0", label: "Immediate (0s)" },
  { value: "300", label: "5 minutes" },
  { value: "3600", label: "1 hour" },
  { value: "86400", label: "24 hours" },
  { value: "604800", label: "7 days" },
];

function OptionSelect({
  id,
  value,
  onChange,
  options,
}: {
  id: string;
  value: string;
  onChange: (value: string) => void;
  options: readonly { value: string; label: string }[];
}) {
  return (
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger id={id} className="w-full">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {options.map((option) => (
          <SelectItem key={option.value} value={option.value}>
            {option.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

/**
 * Shows a new token, which cannot be retrieved again.
 *
 * It can only be closed with its button, because losing the token by accident would be costly.
 */
function SecretDialog({ secret, onClose }: { secret: ApiTokenSecret; onClose: () => void }) {
  return (
    <Dialog open>
      <DialogContent
        showCloseButton={false}
        onEscapeKeyDown={(event) => event.preventDefault()}
        onInteractOutside={(event) => event.preventDefault()}
      >
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <KeyRoundIcon className="size-4" />
            Copy your new API key
          </DialogTitle>
          <DialogDescription>
            The key for "{secret.apiToken.name}" is shown only once. Store it in a safe place.
          </DialogDescription>
        </DialogHeader>
        <WarningAlert message={secret.warning} />
        <textarea
          readOnly
          value={secret.jwt}
          rows={6}
          aria-label="New API key"
          onFocus={(event) => event.target.select()}
          className="w-full min-w-0 resize-none rounded-md border bg-muted/50 p-3 font-mono text-xs break-all"
        />
        <DialogFooter>
          <CopyButton value={secret.jwt} label="API key" />
          <Button onClick={onClose}>I have stored the key</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Dialog to create a token. Asks for the database unless it is given.
 *
 * @param props - Optional database UUID and event handlers. `onCreated` is called before the user
 * has closed the dialog that shows the key.
 * @returns The form, and then the dialog that shows the key.
 */
export function CreateTokenDialog({
  databaseUuid,
  onClose,
  onCreated,
}: {
  databaseUuid?: string;
  onClose: () => void;
  onCreated: () => void;
}) {
  const [name, setName] = useState("");
  const [database, setDatabase] = useState(databaseUuid ?? "");
  const [permission, setPermission] = useState("rw");
  const [lifetime, setLifetime] = useState("never");
  const [secret, setSecret] = useState<ApiTokenSecret>();
  const { isPending, error, run } = useAction();

  if (secret !== undefined) return <SecretDialog secret={secret} onClose={onClose} />;
  const submit = () =>
    run(async () => {
      const created = await createApiToken({
        databaseUuid: database,
        name,
        rw: permission === "rw",
        expiresInSeconds: lifetime === "never" ? null : Number(lifetime),
      });
      setSecret(created);
      onCreated();
    });

  return (
    <Dialog open onOpenChange={() => !isPending && onClose()}>
      <DialogContent>
        <form
          className="grid gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <DialogHeader>
            <DialogTitle>Create API Key</DialogTitle>
            <DialogDescription>An API key grants access to a single database.</DialogDescription>
          </DialogHeader>
          <div className="grid gap-2">
            <Label htmlFor="token-name">Name</Label>
            <Input
              id="token-name"
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="production-server"
              autoComplete="off"
              required
            />
          </div>
          {databaseUuid === undefined && (
            <div className="grid gap-2">
              <Label htmlFor="token-database">Database</Label>
              <DatabaseSelect id="token-database" value={database} onChange={setDatabase} />
            </div>
          )}
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="grid gap-2">
              <Label htmlFor="token-permission">Permission</Label>
              <OptionSelect
                id="token-permission"
                value={permission}
                onChange={setPermission}
                options={[
                  { value: "rw", label: "Read and write" },
                  { value: "ro", label: "Read only" },
                ]}
              />
            </div>
            <div className="grid gap-2">
              <Label htmlFor="token-lifetime">Expires after</Label>
              <OptionSelect
                id="token-lifetime"
                value={lifetime}
                onChange={setLifetime}
                options={LIFETIMES}
              />
            </div>
          </div>
          <ErrorAlert error={error} />
          <DialogFooter>
            <Button type="submit" disabled={isPending || name.trim() === "" || database === ""}>
              {isPending ? "Creating..." : "Create API Key"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Dialog to replace a token with a new one.
 *
 * @param props - Active token and event handlers. `onRotated` is called before the user has closed
 * the dialog that shows the new key.
 * @returns The form, and then the dialog that shows the new key.
 */
export function RotateTokenDialog({
  token,
  onClose,
  onRotated,
}: {
  token: ApiToken;
  onClose: () => void;
  onRotated: () => void;
}) {
  const [gracePeriod, setGracePeriod] = useState("3600");
  const [secret, setSecret] = useState<ApiTokenSecret>();
  const { isPending, error, run } = useAction();

  if (secret !== undefined) return <SecretDialog secret={secret} onClose={onClose} />;
  const submit = () =>
    run(async () => {
      const rotated = await rotateApiToken(token.jti, Number(gracePeriod));
      setSecret(rotated);
      onRotated();
    });

  return (
    <Dialog open onOpenChange={() => !isPending && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Rotate API Key</DialogTitle>
          <DialogDescription>
            Creates a new key with the same name, permission and lifetime as "{token.name}".
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-2">
          <Label htmlFor="grace-period">Keep the old key usable for</Label>
          <OptionSelect
            id="grace-period"
            value={gracePeriod}
            onChange={setGracePeriod}
            options={GRACE_PERIODS}
          />
          <p className="text-xs text-muted-foreground">
            {gracePeriod === "0"
              ? "The old key stops working at once, and its open connections are closed."
              : "Replace the old key in all applications before this period ends."}
          </p>
        </div>
        <ErrorAlert error={error} />
        <DialogFooter>
          <Button
            variant={gracePeriod === "0" ? "destructive" : "default"}
            disabled={isPending}
            onClick={submit}
          >
            {isPending ? "Rotating..." : "Rotate API Key"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
