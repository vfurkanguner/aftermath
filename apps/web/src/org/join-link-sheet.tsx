import { openAddMac } from "@/remote/add-mac-host";
import { useCallback, useEffect, useState } from "react";
import { pushNoticeToast } from "@/board/toast-store";
import { lazyComponent } from "@/lib/lazy-component";
import { appLinkNotice } from "./join-link-model";
import type { JoinLinkDialogProps } from "./join-link-dialog";

const LazyJoinLinkDialog = lazyComponent<JoinLinkDialogProps>(() =>
  import("./join-link-dialog").then((m) => m.JoinLinkDialog),
);

let nextSeq = 1;

/**
 * Lightweight listener shell mounted once at the shell root: listens for `aftermath://join/<token>`
 * links and lazy-loads the join dialog only when an invite link arrives.
 */
export function AppLinkHost() {
  const [request, setRequest] = useState<{ readonly token: string; readonly seq: number } | null>(null);

  useEffect(() => {
    const listen = window.aftermathShell?.onAppLink;
    if (listen === undefined) return;
    return listen((event) => {
      if (event.kind === "join") {
        setRequest({ token: event.token, seq: nextSeq++ });
        return;
      }
      if (event.kind === "add-mac") return openAddMac();
      const notice = appLinkNotice(event);
      if (notice !== null) pushNoticeToast(notice);
    });
  }, []);

  const onDone = useCallback(() => setRequest(null), []);
  if (request === null) return null;
  return <LazyJoinLinkDialog request={request} onDone={onDone} />;
}
