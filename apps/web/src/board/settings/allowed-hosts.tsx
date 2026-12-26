import { ALLOWED_HOSTS_INPUT_MAX, ALLOWED_HOSTS_MAX, type AllowedHosts, allowedHostsIssue, formatAllowedHosts } from "@aftermath/contracts";
import { useEffect, useState } from "react";
import { Textarea } from "@/components/ui/textarea";
import { actionErrorCopy } from "@/data/board";
import { call } from "@/data/connection";
import { BlockRow, CheckSwitch, FieldError, Row, useCommitted } from "./rows";

const COPY = {
  title: "Allowed hosts",
  hint: "Sandboxed Claude and Codex shell commands reach only package registries, this project's git server and the hosts below. Background jobs reach only this computer. Web search and fetch, MCP servers, other agents and test suites are not limited, and neither are agent threads while Settings › Sandbox starts them unsandboxed.",
  list: "More hosts",
  listHint: "Separated by commas. *.example.com covers its subdomains. Applies from the next turn.",
  placeholder: "api.example.com, *.example.org",
  tooMany: `At most ${ALLOWED_HOSTS_MAX} hosts.`,
  always: (hosts: ReadonlyArray<string>) => `Always allowed: ${formatAllowedHosts(hosts)}`,
  loadFailed: "Could not load the allowed hosts.",
} as const;

const invalidHost = (host: string): string => `"${host}" is not a host name, such as api.example.com or *.example.com (no https:// or path).`;

/** A project's allowed hosts (contracts `allowed-hosts.ts`): the switch, then the owner's own hosts. */
export function AllowedHostsRows({ projectId }: { projectId: string }) {
  const [stored, setStored] = useState<AllowedHosts | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void call((c) => c.GetAllowedHosts({ projectId })).then((r) => {
      if (!live) return;
      if (r.ok) setStored(r.value);
      else setError(COPY.loadFailed);
    });
    return () => {
      live = false;
    };
  }, [projectId]);

  const save = async (patch: { readonly on?: boolean; readonly value?: string }): Promise<string | null> => {
    const r = await call((c) => c.SetAllowedHosts({ projectId, ...patch }));
    if (!r.ok) return actionErrorCopy(r.error);
    setStored(r.value);
    return null;
  };
  const toggle = async (on: boolean): Promise<string | null> => {
    const refused = await save({ on });
    setError(refused);
    return refused;
  };
  return (
    <>
      <Row label={COPY.title} labelId="allowed-hosts-label" hint={error === null ? COPY.hint : <FieldError error={error} />}>
        <CheckSwitch data-testid="allowed-hosts" aria-labelledby="allowed-hosts-label" checked={stored?.on ?? false} disabled={stored === null} onChange={toggle} />
      </Row>
      {stored?.on === true ? <HostsField stored={stored} commit={(value) => save({ value })} /> : null}
    </>
  );
}

function HostsField({ stored, commit }: { stored: AllowedHosts; commit: (value: string) => Promise<string | null> }) {
  const field = useCommitted(
    formatAllowedHosts(stored.hosts),
    (text) => {
      const issue = allowedHostsIssue(text);
      if (issue === null) return commit(text);
      return issue.kind === "too-many" ? COPY.tooMany : invalidHost(issue.host);
    },
    { multiline: true },
  );
  return (
    <BlockRow
      label={COPY.list}
      htmlFor="allowed-hosts-list"
      hint={
        <span className="flex flex-col gap-1">
          {field.error === null ? <span>{COPY.listHint}</span> : <FieldError error={field.error} testId="allowed-hosts-error" />}
          <span data-testid="allowed-hosts-always">{COPY.always(stored.builtIn)}</span>
        </span>
      }
    >
      <Textarea
        id="allowed-hosts-list"
        data-testid="allowed-hosts-list"
        className="max-h-32 min-h-16 overflow-auto font-mono text-ui-sm md:text-ui-sm"
        placeholder={COPY.placeholder}
        maxLength={ALLOWED_HOSTS_INPUT_MAX}
        {...field.props}
      />
    </BlockRow>
  );
}
