import { Button } from "@/components/ui/button";
import { type Leaving, markLeaving } from "./leaving";
import { sendLeaving } from "./leaving-send";

/** What can be done with a message that was not sent. */
export function LeavingFailed({ threadId, message }: { threadId: string; message: Leaving }) {
  const { id, failed } = message;
  return failed === undefined ? null : (
    <>
      <Button type="button" variant="ghost" size="compact" data-testid="message-not-sent-retry" className="shrink-0 text-text" onClick={() => void sendLeaving(threadId, id)}>
        Try again
      </Button>
      <Button type="button" variant="ghost" size="compact" data-testid="message-not-sent-edit" className="shrink-0 text-text-muted hover:text-text" onClick={() => markLeaving(threadId, id, { reason: failed.reason, edit: true })}>
        Edit
      </Button>
    </>
  );
}
