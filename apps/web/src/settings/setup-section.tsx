import type { OnboardingPrefs } from "@aftermath/contracts";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { SettingRow } from "@/components/ui/field";
import { Section } from "@/components/ui/section";
import { restart } from "@/onboarding/onboarding-model";
import { saveOnboarding } from "@/onboarding/onboarding-store";
import { RowNote } from "./row-note";
import { closeSettings } from "./settings-store";

const LABEL = "Setup";
const HINT = "Sign-in, your workspace, agents, machines, projects, preferences and your phone, step by step.";
const COPY_RUN_AGAIN = "Run setup again";
const COPY_FAILED = "Could not open setup. Try again.";

/** Settings → General → Setup: "Run setup again" reopens onboarding at Welcome (spec 2026-12-11). */
export function SetupSection({ onboarding }: { readonly onboarding: OnboardingPrefs }) {
  const [failed, setFailed] = useState(false);
  const run = () => {
    setFailed(false);
    void saveOnboarding(restart(onboarding)).then((ok) => {
      if (ok) closeSettings();
      else setFailed(true);
    });
  };
  return (
    <Section data-testid="settings-setup" title={LABEL}>
      <SettingRow
        label={COPY_RUN_AGAIN}
        hint={HINT}
        aside={
          <Button data-testid="settings-run-setup" variant="secondary" size="sm" onClick={run}>
            {COPY_RUN_AGAIN}
          </Button>
        }
      />
      {failed ? (
        <RowNote data-testid="settings-run-setup-failed" tone="danger">
          {COPY_FAILED}
        </RowNote>
      ) : null}
    </Section>
  );
}
