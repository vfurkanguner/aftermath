import type { Artifact } from "@aftermath/contracts";
import { expect, it } from "vite-plus/test";
import { filterArtifacts } from "./gallery-view";

const art = (id: string, title: string, kind: Artifact["kind"], projectId = "p"): Artifact => ({ id, title, kind, projectId, threadId: null, agent: "codex", version: 1, createdMs: 0, updatedMs: 0 });
const all = [art("1", "Checkout redesign", "design"), art("2", "Slow tests", "page"), art("3", "Checkout traffic", "page", "q")];
const ids = (by: Partial<Parameters<typeof filterArtifacts>[1]>) => filterArtifacts(all, { kind: "all", projectId: null, query: "", ...by }).map((a) => a.id);

it("filters by kind, project and every word of the search", () => {
  expect(ids({})).toEqual(["1", "2", "3"]);
  expect(ids({ kind: "page" })).toEqual(["2", "3"]);
  expect(ids({ projectId: "q" })).toEqual(["3"]);
  expect(ids({ query: " CHECKOUT re" })).toEqual(["1"]);
  expect(ids({ query: "checkout", kind: "page", projectId: "p" })).toEqual([]);
});
