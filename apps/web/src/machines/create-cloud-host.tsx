import { CLOUD_SIZES, type CloudSize, MACHINES_COPY } from "@aftermath/contracts";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SegmentedControl, SegmentedControlItem } from "@/components/ui/segmented-control";
import { call } from "@/data/connection";
import { TopUpButtons, useCloudBilling } from "./cloud-balance";
import { cloudFailureText, coversHour, money, priceText } from "./machine-words";

/** Cloud 3: a name and a size make a cloud host for this Mac's account; what it costs is said before. */
export function CreateCloudHost({ onCreated }: { readonly onCreated: () => void }) {
  const [name, setName] = useState("");
  const [size, setSize] = useState<CloudSize>("standard");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const state = useCloudBilling();
  const { billing } = state;
  const copy = MACHINES_COPY.cloudCreate;
  const covered = billing === null || coversHour(billing, size);
  const price = billing === null ? "" : priceText(billing, size);
  const create = () => {
    setBusy(true);
    setError(null);
    void call((c) => c.CreateCloudHost({ name: name.trim() === "" ? copy.namePlaceholder : name.trim(), size })).then((r) => {
      setBusy(false);
      if (r.ok) onCreated();
      else setError(cloudFailureText(r.error));
    });
  };
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-1.5">
        <span className="text-ui-sm text-text-muted">{copy.sizeLabel}</span>
        <SegmentedControl aria-label={copy.sizeLabel} data-testid="add-cloud-size" value={size} onValueChange={(v) => setSize(v as CloudSize)}>
          {CLOUD_SIZES.map((s) => (
            <SegmentedControlItem key={s} value={s} data-testid={`add-cloud-size-${s}`}>
              {copy.sizes[s].label}
            </SegmentedControlItem>
          ))}
        </SegmentedControl>
        <span data-testid="add-cloud-specs" className="text-ui-sm text-text">
          {copy.sizes[size].specs}
        </span>
        {price === "" ? null : (
          <span data-testid="add-cloud-price" className="text-ui-sm text-text-muted">
            {price}
          </span>
        )}
      </div>
      <div className="flex flex-col gap-1.5">
        <span className="text-ui-sm text-text-muted">{copy.nameLabel}</span>
        <div className="flex gap-2">
          <Input
            data-testid="add-cloud-name"
            value={name}
            placeholder={copy.namePlaceholder}
            maxLength={100}
            onChange={(e) => {
              setName(e.target.value);
              setError(null);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !busy && covered) create();
            }}
          />
          <Button type="button" data-testid="add-cloud-create" disabled={busy || !covered} onClick={create}>
            {busy ? copy.creating : copy.create}
          </Button>
        </div>
      </div>
      {covered || billing === null ? null : (
        <div data-testid="add-cloud-needs-balance" className="flex flex-col gap-1.5">
          <span className="text-ui-sm text-text">{copy.needsBalance.replace("{balance}", money(billing.balanceCents))}</span>
          <TopUpButtons state={state} />
        </div>
      )}
      <span className="text-ui-sm text-text-muted">{copy.help}</span>
      {error === null ? null : (
        <span data-testid="add-cloud-error" role="alert" className="text-ui-sm text-status-danger">
          {error}
        </span>
      )}
    </div>
  );
}
