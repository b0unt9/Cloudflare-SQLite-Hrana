import { type ReactNode, useId, useState } from "react";
import { ErrorAlert } from "@/components/feedback";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useAction } from "@/hooks/use-action";

/**
 * Asks for confirmation and performs an operation.
 *
 * The dialog stays open until the operation has succeeded, so that an error remains visible.
 *
 * @param props - Dialog state, texts and the operation. If `confirmationText` is set, the user has
 * to type it first. If `onConfirm` rejects, its error is shown.
 * @returns The dialog, which cannot be closed while the operation is running.
 */
export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  actionLabel,
  confirmationText,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: ReactNode;
  actionLabel: string;
  /** Text that the user has to type before the operation can start. */
  confirmationText?: string;
  onConfirm: () => Promise<void>;
}) {
  const inputId = useId();
  const [typed, setTyped] = useState("");
  const { isPending, error, run, reset } = useAction();
  const isConfirmed = confirmationText === undefined || typed === confirmationText;

  const changeOpen = (next: boolean) => {
    if (isPending) return;
    setTyped("");
    reset();
    onOpenChange(next);
  };
  const confirm = async () => {
    if (await run(onConfirm)) {
      setTyped("");
      onOpenChange(false);
    }
  };

  return (
    <AlertDialog open={open} onOpenChange={changeOpen}>
      <AlertDialogContent>
        <form
          className="grid gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (isConfirmed && !isPending) void confirm();
          }}
        >
          <AlertDialogHeader>
            <AlertDialogTitle>{title}</AlertDialogTitle>
            <AlertDialogDescription>{description}</AlertDialogDescription>
          </AlertDialogHeader>
          {confirmationText !== undefined && (
            <div className="grid gap-2">
              <Label htmlFor={inputId} className="block leading-normal">
                Type <strong className="break-all">{confirmationText}</strong> to confirm
              </Label>
              <Input
                id={inputId}
                value={typed}
                onChange={(event) => setTyped(event.target.value)}
                autoComplete="off"
                autoFocus
              />
            </div>
          )}
          <ErrorAlert error={error} />
          <AlertDialogFooter>
            <AlertDialogCancel type="button" disabled={isPending}>
              Cancel
            </AlertDialogCancel>
            <Button type="submit" variant="destructive" disabled={!isConfirmed || isPending}>
              {isPending ? "Please wait..." : actionLabel}
            </Button>
          </AlertDialogFooter>
        </form>
      </AlertDialogContent>
    </AlertDialog>
  );
}
