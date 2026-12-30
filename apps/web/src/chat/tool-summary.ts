import {
  AGENT_CONSULT_TOOL,
  ARTIFACT_PUBLISH_TOOL,
  ARTIFACTS_SERVER_NAME,
  CONSULT_SERVER_NAME,
  NOTES_SERVER_NAME,
  ADD_REPO_TOOL,
  COMMENT_ANSWER_TOOL,
  COMMENTS_SERVER_NAME,
  PANEL_SERVER_NAME,
  PEER_ASK_TOOL,
  PEER_LIST_TOOL,
} from "@aftermath/contracts";
import { botAsk } from "@/bots/bot-words";
import { doneCount, parseTodos, TASK_UPDATE_TOOL, TODO_WRITE_TOOL } from "@/data/task-list";

const field = (input: unknown, key: string): string | null => {
  if (typeof input !== "object" || input === null) return null;
  const value = (input as Record<string, unknown>)[key];
  return typeof value === "string" && value.length > 0 ? value : null;
};

const VERBS: Record<string, { pending: string; done: string; key: string }> = {
  Bash: { pending: "Run", done: "Ran", key: "command" },
  Edit: { pending: "Edit", done: "Edited", key: "file_path" },
  MultiEdit: { pending: "Edit", done: "Edited", key: "file_path" },
  Write: { pending: "Write", done: "Wrote", key: "file_path" },
  Read: { pending: "Read", done: "Read", key: "file_path" },
  Skill: { pending: "Use skill", done: "Used skill", key: "skill" },
  Grep: { pending: "Search", done: "Searched", key: "pattern" },
  Glob: { pending: "Find", done: "Found", key: "pattern" },
  WebFetch: { pending: "Fetch", done: "Fetched", key: "url" },
  Agent: { pending: "Start agent", done: "Ran agent", key: "description" },
  TaskCreate: { pending: "Add task", done: "Added task", key: "subject" },
};

/** The side panel's own tools: what the row says while the call runs, and once it is done. */
const OWN_TOOL_TEXT: Readonly<Record<string, readonly [string, string]>> = {
  [`mcp__${ARTIFACTS_SERVER_NAME}__artifact_list`]: ["List artifacts", "Listed artifacts"],
  [`mcp__${ARTIFACTS_SERVER_NAME}__artifact_read`]: ["Read an artifact", "Read an artifact"],
  [`mcp__${ARTIFACTS_SERVER_NAME}__artifact_rename`]: ["Rename an artifact", "Renamed an artifact"],
  [`mcp__${ARTIFACTS_SERVER_NAME}__artifact_restore`]: ["Restore an artifact's version", "Restored an artifact's version"],
  [`mcp__${ARTIFACTS_SERVER_NAME}__artifact_delete`]: ["Delete an artifact", "Deleted an artifact"],
  [`mcp__${ARTIFACTS_SERVER_NAME}__artifact_share`]: ["Share an artifact", "Shared an artifact"],
  [`mcp__${ARTIFACTS_SERVER_NAME}__artifact_unshare`]: ["Stop sharing an artifact", "Stopped sharing an artifact"],
  [`mcp__${ARTIFACTS_SERVER_NAME}__design_edit`]: ["Change a screen", "Changed a screen"],
  [`mcp__${ARTIFACTS_SERVER_NAME}__design_remove_screen`]: ["Remove a screen", "Removed a screen"],
  [`mcp__${ARTIFACTS_SERVER_NAME}__design_page`]: ["Change the pages", "Changed the pages"],
  [`mcp__${ARTIFACTS_SERVER_NAME}__design_tweak`]: ["Set a tweak", "Set a tweak"],
  [`mcp__${ARTIFACTS_SERVER_NAME}__design_style`]: ["Style an element", "Styled an element"],
  [`mcp__${ARTIFACTS_SERVER_NAME}__design_arrange`]: ["Arrange screens", "Arranged screens"],
  [`mcp__${ARTIFACTS_SERVER_NAME}__design_find`]: ["Find words in a design", "Found words in a design"],
  [`mcp__${ARTIFACTS_SERVER_NAME}__design_guides`]: ["Set the guides", "Set the guides"],
  [`mcp__${ARTIFACTS_SERVER_NAME}__design_use_system`]: ["Use a design system", "Used a design system"],
  [`mcp__${ARTIFACTS_SERVER_NAME}__design_look`]: ["Look at a design", "Looked at a design"],
  [`mcp__${ARTIFACTS_SERVER_NAME}__design_people`]: ["See who has a design open", "Saw who has a design open"],
  [`mcp__${ARTIFACTS_SERVER_NAME}__design_export`]: ["Export a design", "Exported a design"],
  [`mcp__${ARTIFACTS_SERVER_NAME}__system_read`]: ["Read a design system", "Read a design system"],
  [`mcp__${ARTIFACTS_SERVER_NAME}__system_set`]: ["Change a design system", "Changed a design system"],
  [`mcp__${ARTIFACTS_SERVER_NAME}__system_remove`]: ["Remove from a design system", "Removed from a design system"],
  [`mcp__${ARTIFACTS_SERVER_NAME}__pdf_open`]: ["Open a PDF", "Opened a PDF"],
  [`mcp__${ARTIFACTS_SERVER_NAME}__pdf_create`]: ["Make a PDF", "Made a PDF"],
  [`mcp__${ARTIFACTS_SERVER_NAME}__pdf_read`]: ["Read a PDF", "Read a PDF"],
  [`mcp__${ARTIFACTS_SERVER_NAME}__pdf_search`]: ["Search a PDF", "Searched a PDF"],
  [`mcp__${ARTIFACTS_SERVER_NAME}__pdf_highlight`]: ["Highlight a PDF", "Highlighted a PDF"],
  [`mcp__${ARTIFACTS_SERVER_NAME}__pdf_fill`]: ["Fill a form", "Filled a form"],
  [`mcp__${ARTIFACTS_SERVER_NAME}__pdf_pages`]: ["Arrange pages", "Arranged pages"],
  [`mcp__${ARTIFACTS_SERVER_NAME}__pdf_show`]: ["Show a page", "Showed a page"],
  [`mcp__${ARTIFACTS_SERVER_NAME}__sheet_read`]: ["Read a spreadsheet", "Read a spreadsheet"],
  [`mcp__${ARTIFACTS_SERVER_NAME}__sheet_write`]: ["Write cells", "Wrote cells"],
  [`mcp__${ARTIFACTS_SERVER_NAME}__sheet_format`]: ["Format cells", "Formatted cells"],
  [`mcp__${ARTIFACTS_SERVER_NAME}__sheet_rows`]: ["Change rows or columns", "Changed rows or columns"],
  [`mcp__${ARTIFACTS_SERVER_NAME}__sheet_sort`]: ["Sort rows", "Sorted rows"],
  [`mcp__${ARTIFACTS_SERVER_NAME}__sheet_fill`]: ["Fill cells", "Filled cells"],
  [`mcp__${ARTIFACTS_SERVER_NAME}__sheet_tabs`]: ["Change the tabs", "Changed the tabs"],
  [`mcp__${ARTIFACTS_SERVER_NAME}__whiteboard_read`]: ["Read a whiteboard", "Read a whiteboard"],
  [`mcp__${ARTIFACTS_SERVER_NAME}__whiteboard_put`]: ["Draw on a whiteboard", "Drew on a whiteboard"],
  [`mcp__${ARTIFACTS_SERVER_NAME}__whiteboard_diagram`]: ["Draw a diagram", "Drew a diagram"],
  [`mcp__${ARTIFACTS_SERVER_NAME}__whiteboard_remove`]: ["Remove items", "Removed items"],
  [`mcp__${ARTIFACTS_SERVER_NAME}__whiteboard_order`]: ["Reorder items", "Reordered items"],
  [`mcp__${NOTES_SERVER_NAME}__note_list`]: ["List notes", "Listed notes"],
  [`mcp__${NOTES_SERVER_NAME}__note_read`]: ["Read a note", "Read a note"],
  [`mcp__${NOTES_SERVER_NAME}__note_create`]: ["Write a note", "Wrote a note"],
  [`mcp__${NOTES_SERVER_NAME}__note_update`]: ["Edit a note", "Edited a note"],
  [`mcp__${NOTES_SERVER_NAME}__note_pin`]: ["Pin or unpin a note", "Pinned or unpinned a note"],
  [`mcp__${NOTES_SERVER_NAME}__note_archive`]: ["Archive or restore a note", "Archived or restored a note"],
  [ADD_REPO_TOOL]: ["Add a repository to the thread", "Added a repository to the thread"],
  [`mcp__${COMMENTS_SERVER_NAME}__${COMMENT_ANSWER_TOOL}`]: ["Answer a comment", "Answered a comment"],
  [`mcp__${PANEL_SERVER_NAME}__panel_open`]: ["Open the side panel", "Opened the side panel"],
  [`mcp__${PANEL_SERVER_NAME}__panel_close`]: ["Close the side panel", "Closed the side panel"],
  [`mcp__${PANEL_SERVER_NAME}__panel_close_tab`]: ["Close a side panel tab", "Closed a side panel tab"],
  [`mcp__${PANEL_SERVER_NAME}__panel_editor`]: ["Save or close a file in the Editor", "Saved or closed a file in the Editor"],
  [`mcp__${CONSULT_SERVER_NAME}__${PEER_LIST_TOOL}`]: ["Check other threads & agents", "Checked other threads & agents"],
};

/**
 * One line for a tool row's header; unknown tools fall back to their name.
 * Past tense only once the tool has completed (`completed`); intent wording
 * while it is running or waiting for approval.
 */
export const toolSummary = (name: string, input: unknown, completed = true): string => {
  if (name === TODO_WRITE_TOOL) {
    // The whole list each call: its count says more than the name.
    const tasks = parseTodos(input);
    if (tasks === null) return name;
    return `${completed ? "Updated" : "Update"} tasks (${doneCount(tasks)}/${tasks.length} done)`;
  }
  if (name === TASK_UPDATE_TOOL) {
    const id = field(input, "taskId");
    if (id === null) return name;
    const status = field(input, "status");
    const verb = completed ? "Updated" : "Update";
    return `${verb} task #${id}${status === null ? "" : ` (${status.replace("_", " ")})`}`;
  }
  if (name === ARTIFACT_PUBLISH_TOOL) {
    const title = field(input, "title");
    if (title !== null) return `${completed ? "Published" : "Publish"} ${title}`;
    return completed ? "Published a new version" : "Publish a new version";
  }
  if (name === `mcp__${ARTIFACTS_SERVER_NAME}__design_create` || name === `mcp__${ARTIFACTS_SERVER_NAME}__whiteboard_create` || name === `mcp__${ARTIFACTS_SERVER_NAME}__sheet_create` || name === `mcp__${ARTIFACTS_SERVER_NAME}__system_create`) return `${completed ? "Started" : "Start"} ${field(input, "title") ?? "an artifact"}`;
  if (name === `mcp__${ARTIFACTS_SERVER_NAME}__design_screen`) return `${completed ? "Drew" : "Draw"} ${field(input, "screen") ?? "a screen"}`;
  if (name === `mcp__${CONSULT_SERVER_NAME}__${AGENT_CONSULT_TOOL}`) {
    const who = field(input, "agent");
    const label = who === null || who === "other" ? "another agent" : who;
    return `${completed ? "Asked" : "Ask"} ${label}`;
  }
  if (name === `mcp__${CONSULT_SERVER_NAME}__${PEER_ASK_TOOL}`) {
    return completed ? "Asked another thread" : "Ask another thread";
  }
  const bot = botAsk(name, input);
  if (bot !== null) return bot.title.replace(/\?$/, "");
  const own = OWN_TOOL_TEXT[name];
  if (own !== undefined) return own[completed ? 1 : 0];
  const verbs = VERBS[name];
  if (verbs === undefined) return name;
  const value = field(input, verbs.key);
  if (value === null) return name;
  const verb = completed ? verbs.done : verbs.pending;
  return name === "Bash" ? `${verb} \`${value}\`` : `${verb} ${value}`;
};
