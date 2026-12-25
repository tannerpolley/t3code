import { T, useGT, plural, part } from "gt-react";
import { type ReactNode, useRef } from "react";

import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";

interface DesktopUpdateInstallDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly releaseNotes?: ReactNode;
  readonly version: string | null;
  readonly runningCount: number;
  readonly canDrain: boolean;
  readonly busy?: boolean;
  readonly onRestartNow: () => void;
  readonly onRestartWhenIdle: () => void;
}

export function DesktopUpdateInstallDialog({
  open,
  onOpenChange,
  releaseNotes,
  version,
  runningCount,
  canDrain,
  busy = false,
  onRestartNow,
  onRestartWhenIdle,
}: DesktopUpdateInstallDialogProps) {
  const gt = useGT();
  const cancelRef = useRef<HTMLButtonElement>(null);
  const offerDrain = runningCount > 0 && canDrain;

  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogPopup
        initialFocus={cancelRef}
        finalFocus={(closeType) => closeType === "keyboard"}
      >
        <AlertDialogHeader>
          <AlertDialogTitle>
            {version ? gt`Install T3 Code ${{ version }}?` : gt`Install update and restart?`}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {runningCount > 0
              ? gt`${plural({ count: runningCount }, { one: part`${{ count: runningCount }} agent is still running. Wait for active agents to finish before restarting, or restart now and resume them after the update.`, other: part`${{ count: runningCount }} agents are still running. Wait for active agents to finish before restarting, or restart now and resume them after the update.` })}`
              : gt`T3 Code will restart to finish installing the update.`}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {releaseNotes}
        <AlertDialogFooter>
          <AlertDialogClose ref={cancelRef} render={<Button variant="outline" disabled={busy} />}>
            <T>Cancel</T>
          </AlertDialogClose>
          {offerDrain ? (
            <>
              <Button variant="outline" disabled={busy} onClick={onRestartNow}>
                <T>Restart now</T>
              </Button>
              <Button disabled={busy} onClick={onRestartWhenIdle}>
                <T>Restart when idle</T>
              </Button>
            </>
          ) : (
            <Button disabled={busy} onClick={onRestartNow}>
              <T>Restart now</T>
            </Button>
          )}
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}
