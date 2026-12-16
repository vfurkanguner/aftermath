import { type ApnsStatus, PUSH_COPY } from "@aftermath/contracts";
import { useCallback, useEffect, useState } from "react";
import { call, onConnected } from "@/data/connection";
import { Effect } from "effect";
import { Button } from "@/components/ui/button";
import { Field, SettingRow } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Section } from "@/components/ui/section";
import { StatusBadge } from "@/components/ui/status";
import { Textarea } from "@/components/ui/textarea";
import { RowNote } from "./row-note";

/*
 * Settings → Remote access → "iPhone notifications" (iPhone spec §6.1, host-only): the owner's APNs
 * key (Key ID, Team ID and the .p8 text), sealed on this Mac. The .p8 never comes back: the status
 * shows only the Key ID and how many iPhones registered.
 */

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

  const configured = status?.configured === true;
  const relayed = status?.relay === true;
  return (
    <Section data-testid="iphone-notifications" title={PUSH_COPY.sectionTitle} description={PUSH_COPY.sectionNote}>
      <SettingRow
        label="APNs key"
        aside={
          <>
            {status === null ? null : (
              <StatusBadge
                data-testid="iphone-notifications-status"
                data-configured={configured ? "true" : "false"}
                data-relay={relayed ? "true" : "false"}
                tone={configured || relayed ? "success" : "neutral"}
              >
                {configured
                  ? PUSH_COPY.configured.replace("{keyId}", status.keyId ?? "").replace("{count}", String(status.registered))
                  : relayed
                    ? PUSH_COPY.relayed.replace("{count}", String(status.registered))
                    : PUSH_COPY.notConfigured}
              </StatusBadge>
            )}
            {configured ? (
              <Button data-testid="iphone-notifications-clear" variant="danger" size="sm" onClick={clear}>
                {PUSH_COPY.clear}
              </Button>
            ) : null}
          </>
        }
      />
      <div className="flex flex-col gap-3 px-4 py-3">
        <div className="grid grid-cols-2 gap-3">
          <Field label={PUSH_COPY.keyIdLabel}>
            <Input
              data-testid="apns-key-id"
              value={keyId}
              spellCheck={false}
              autoComplete="off"
              className="font-mono"
              onChange={(e) => setKeyId(e.target.value.toUpperCase())}
            />
          </Field>
          <Field label={PUSH_COPY.teamIdLabel}>
            <Input
              data-testid="apns-team-id"
              value={teamId}
              spellCheck={false}
              autoComplete="off"
              className="font-mono"
              onChange={(e) => setTeamId(e.target.value.toUpperCase())}
            />
          </Field>
        </div>
        <Field label={PUSH_COPY.p8Label}>
          <Textarea
            data-testid="apns-p8"
            placeholder={PUSH_COPY.p8Placeholder}
            value={p8}
            rows={4}
            spellCheck={false}
            autoComplete="off"
            className="font-mono text-ui-sm md:text-ui-sm"
            onChange={(e) => setP8(e.target.value)}
          />
        </Field>
        <div className="flex justify-end">
          <Button
            data-testid="apns-save"
            variant="secondary"
            size="sm"
            onClick={save}
            disabled={busy || keyId === "" || teamId === "" || p8.trim() === ""}
          >
            {PUSH_COPY.save}
          </Button>
        </div>
      </div>
      {failed !== null ? (
        <RowNote data-testid="iphone-notifications-failed" tone="danger">
          {failed}
        </RowNote>
      ) : null}
    </Section>
  );
}
