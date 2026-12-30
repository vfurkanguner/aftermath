import { lazyComponent } from "@/lib/lazy-component";
import { type NewProjectAsk, useNewProjectAsk } from "./new-project-store";

const NewProjectDialog = lazyComponent<{ readonly ask: NewProjectAsk }>(() => import("./new-project-dialog").then((m) => m.default));

/** Mounted once in `App`; its dialog loads when a project of several repositories is made. */
export function NewProjectHost() {
  const ask = useNewProjectAsk();
  return ask === null ? null : <NewProjectDialog ask={ask} />;
}
