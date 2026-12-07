import { type ApnsStatus, PUSH_COPY } from "@aftermath/contracts";
import { useCallback, useEffect, useState } from "react";
import { call, onConnected } from "@/data/connection";
import { Effect } from "effect";
import { ActionButton } from "./controls";

/*
 * Settings → Remote access → "iPhone notifications" (iPhone spec §6.1, host-only): the owner's APNs
 * key (Key ID, Team ID and the .p8 text), sealed on this Mac. The .p8 never comes back: the status
 * shows only the Key ID and how many iPhones registered.
 */

const FIELD = "rounded-md border border-border bg-bg px-2 py-1.5 font-mono text-xs text-text outline-none focus-visible:ring-1 focus-visible:ring-ring";

const errorCopy = (error: unknown): string => {
  const e = error as { _tag?: unknown; reason?: unknown };
  if (e._tag === "ApnsKeyInvalid") return e.reason === "key-id" ? PUSH_COPY.invalidKeyId : e.reason === "team-id" ? PUSH_COPY.invalidTeamId : PUSH_COPY.invalidP8;
  if (e._tag === "PushUnavailable") return PUSH_COPY.unavailable;
  return PUSH_COPY.saveFailed;
};

export function IphoneNotifications() {
  const [status, setStatus] = useState<ApnsStatus | null>(null);
  const [keyId, setKeyId] = useState("");
  const [teamId, setTeamId] = useState("");
  const [p8, setP8] = useState("");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);

  const refresh = useCallback(() => {
    void call((c) => c.GetApnsStatus({})).then((r) => {
      if (r.ok) setStatus(r.value);
    });
  }, []);
  useEffect(() => onConnected(() => Effect.sync(refresh)), [refresh]);

  const save = () => {
    setBusy(true);
    setFailed(null);
    void call((c) => c.SetApnsKey({ keyId, teamId, p8 }))
      .then((r) => {
        if (!r.ok) return setFailed(errorCopy(r.error));
        setP8("");
        setKeyId("");
        setTeamId("");
        refresh();
      })
      .finally(() => setBusy(false));
  };
  const clear = () => {
    setBusy(true);
    void call((c) => c.ClearApnsKey({})).finally(() => {
      setBusy(false);
      refresh();
    });
  };

  return (
    <div data-testid="iphone-notifications" className="flex flex-col gap-2 px-4 py-2.5">
      <div className="flex flex-col gap-0.5">
        <span className="text-[13px] text-text">{PUSH_COPY.sectionTitle}</span>
        <span className="text-xs text-text-muted">{PUSH_COPY.sectionNote}</span>
      </div>
      <div className="flex items-center justify-between gap-2">
        <span data-testid="iphone-notifications-status" data-configured={status?.configured === true ? "true" : "false"} className="text-xs text-text-muted">
          {status === null
            ? ""
            : status.configured
              ? PUSH_COPY.configured.replace("{keyId}", status.keyId ?? "").replace("{count}", String(status.registered))
              : PUSH_COPY.notConfigured}
        </span>
        {status?.configured === true ? (
          <ActionButton testId="iphone-notifications-clear" danger onClick={clear}>
            {PUSH_COPY.clear}
          </ActionButton>
        ) : null}
      </div>
      <div className="flex gap-2">
        <input
          data-testid="apns-key-id"
          aria-label={PUSH_COPY.keyIdLabel}
          placeholder={PUSH_COPY.keyIdLabel}
          value={keyId}
          spellCheck={false}
          onChange={(e) => setKeyId(e.target.value.toUpperCase())}
          className={`${FIELD} w-32`}
        />
        <input
          data-testid="apns-team-id"
          aria-label={PUSH_COPY.teamIdLabel}
          placeholder={PUSH_COPY.teamIdLabel}
          value={teamId}
          spellCheck={false}
          onChange={(e) => setTeamId(e.target.value.toUpperCase())}
          className={`${FIELD} w-32`}
        />
      </div>
      <textarea
        data-testid="apns-p8"
        aria-label={PUSH_COPY.p8Label}
        placeholder={PUSH_COPY.p8Placeholder}
        value={p8}
        rows={4}
        spellCheck={false}
        autoComplete="off"
        onChange={(e) => setP8(e.target.value)}
        className={FIELD}
      />
      {failed !== null ? (
        <span data-testid="iphone-notifications-failed" className="text-xs text-danger">
          {failed}
        </span>
      ) : null}
      <div className="flex justify-end">
        <ActionButton testId="apns-save" onClick={save} disabled={busy || keyId === "" || teamId === "" || p8.trim() === ""}>
          {PUSH_COPY.save}
        </ActionButton>
      </div>
    </div>
  );
}
