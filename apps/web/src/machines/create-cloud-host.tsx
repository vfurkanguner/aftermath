import { MACHINES_COPY } from "@aftermath/contracts";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { call } from "@/data/connection";
import { cloudFailureText } from "./machine-words";

/** Cloud 3: one click (and a name) makes a cloud host for this Mac's account. */
export function CreateCloudHost({ onCreated }: { readonly onCreated: () => void }) {
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const create = () => {
    setBusy(true);
    setError(null);
    void call((c) => c.CreateCloudHost({ name: name.trim() === "" ? MACHINES_COPY.cloudCreate.namePlaceholder : name.trim() })).then((r) => {
      setBusy(false);
      if (r.ok) onCreated();
      else setError(cloudFailureText(r.error));
    });
  };
  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-ui-sm text-text-muted">{MACHINES_COPY.cloudCreate.nameLabel}</span>
      <div className="flex gap-2">
        <Input
          data-testid="add-cloud-name"
          value={name}
          placeholder={MACHINES_COPY.cloudCreate.namePlaceholder}
          maxLength={100}
          onChange={(e) => {
            setName(e.target.value);
            setError(null);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !busy) create();
          }}
        />
        <Button type="button" data-testid="add-cloud-create" disabled={busy} onClick={create}>
          {busy ? MACHINES_COPY.cloudCreate.creating : MACHINES_COPY.cloudCreate.create}
        </Button>
      </div>
      <span className="text-ui-sm text-text-muted">{MACHINES_COPY.cloudCreate.help}</span>
      {error === null ? null : (
        <span data-testid="add-cloud-error" role="alert" className="text-ui-sm text-status-danger">
          {error}
        </span>
      )}
    </div>
  );
}
