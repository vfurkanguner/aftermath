import { ACCOUNT_KINDS, type AgentId, type BoardCard, type OutsideAgent, type PermissionMode, type Project, type Thread, type ThreadEvent } from "@aftermath/contracts";
import { type McpAnswer, type McpTool } from "./mcp.js";

/*
 * What an outside agent can do with the app: read the owner's projects, threads and cards, and,
 * when the owner allowed it, start threads and add cards. It writes only into threads it started
 * itself: the owner's own may run without a sandbox or with more freedom than it was given.
 */

export interface OutsideWorld {
  readonly projects: () => Promise<ReadonlyArray<Project>>;
  readonly threads: (projectId: string) => Promise<ReadonlyArray<Thread>>;
  readonly thread: (id: string) => Promise<Thread | undefined>;
  /** The newest turns' words, oldest first. */
  readonly words: (threadId: string, turns: number) => Promise<ReadonlyArray<ThreadEvent>>;
  readonly cards: (projectId: string) => Promise<ReadonlyArray<Pick<BoardCard, "id" | "title" | "column"> & { readonly description: string }>>;
  readonly agents: () => ReadonlyArray<{ readonly id: AgentId; readonly label: string }>;
  /** Always sandboxed. Fails with words for the agent. */
  readonly start: (p: { readonly projectId: string; readonly title: string; readonly text: string; readonly agent: AgentId | undefined; readonly permissionMode: PermissionMode }) => Promise<{ readonly threadId: string; readonly turnId: string }>;
  readonly send: (threadId: string, text: string) => Promise<{ readonly turnId: string }>;
  readonly addCard: (p: { readonly projectId: string; readonly title: string; readonly description: string; readonly permissionMode: PermissionMode; readonly madeBy: string }) => Promise<{ readonly id: string }>;
  /** Where a turn stands; `waiting`: a step waits for the owner's yes. */
  readonly turn: (threadId: string, turnId: string) => Promise<{ readonly state: "running" | "waiting" | "done" | "stopped" | "failed"; readonly answer: string | null }>;
}
/** What it did, for the owner's list. */
export interface OutsideLog {
  readonly sent: (threadId: string, turnId: string, title: string, first: boolean) => void;
  readonly card: (projectName: string) => void;
  readonly answered: (turnId: string) => void;
  /** The newest message this agent sent in a thread it started; undefined for any other thread. */
  readonly ownTurn: (threadId: string) => string | undefined;
}

export const OUTSIDE_INSTRUCTIONS =
  "Aftermath runs coding agents in threads and on a board, on its owner's Mac. Start a thread to hand work over, then wait_for_answer. The owner sees everything you start and approves risky steps there: you cannot approve them, so when a thread waits for them, say so instead of asking again.";

const WAIT_MS = 45_000;
const LOOK_MS = 700;
const TEXT_MAX = 100_000;
const TITLE_MAX = 60;
const READ_TURNS = 10;
const LIST_MAX = 50;

const PROJECT = { type: "string", description: "The project's name, id or folder (a folder inside it works too). list_projects lists them." } as const;
const THREAD = { type: "string", description: "The thread's id.", required: true } as const;
export const OUTSIDE_TOOLS: ReadonlyArray<McpTool> = [
  { name: "list_projects", description: "The owner's projects: name, id, folder.", writes: false, params: {} },
  { name: "list_threads", description: "A project's threads, newest first: id, title, whether it runs.", writes: false, params: { project: { ...PROJECT, required: true } } },
  { name: "read_thread", description: "What was said in a thread, newest messages last.", writes: false, params: { thread: THREAD, messages: { type: "integer", description: `How many of the newest messages to read, with their answers (default ${READ_TURNS}).` } } },
  { name: "list_cards", description: "The cards on a project's board: id, column, title.", writes: false, params: { project: { ...PROJECT, required: true } } },
  { name: "read_card", description: "A card with its description.", writes: false, params: { project: { ...PROJECT, required: true }, card: { type: "string", description: "The card's id.", required: true } } },
  {
    name: "start_thread",
    description: "Start a thread: an agent in Aftermath works on the message in the project's folder. Answers with the thread's id at once; wait_for_answer gives the result.",
    writes: true,
    params: {
      project: { ...PROJECT, required: true },
      message: { type: "string", description: "What to do, with everything the agent needs to know: it does not see your conversation.", required: true },
      title: { type: "string", description: "A few words for the thread's name." },
      agent: { type: "string", description: "Which agent works on it. Leave out for the owner's usual one.", values: ACCOUNT_KINDS },
    },
  },
  { name: "send_message", description: "Say something more in a thread you started, once it has answered.", writes: true, params: { thread: THREAD, message: { type: "string", description: "The message.", required: true } } },
  { name: "wait_for_answer", description: "Wait for the answer in a thread you started. It returns after 45 seconds at most: call it again while the thread still works.", writes: false, params: { thread: THREAD } },
  {
    name: "add_card",
    description: "Add a card to a project's board, in Backlog. The owner decides when work on it starts.",
    writes: true,
    params: { project: { ...PROJECT, required: true }, title: { type: "string", description: "What the card is about, in a few words.", required: true }, description: { type: "string", description: "The details." } },
  },
];
export const toolsFor = (agent: Pick<OutsideAgent, "permission">): ReadonlyArray<McpTool> => (agent.permission === "look" ? OUTSIDE_TOOLS.filter((t) => !t.writes) : OUTSIDE_TOOLS);

const no = (text: string): McpAnswer => ({ text, isError: true });
const word = (v: unknown): string => (typeof v === "string" ? v.trim() : typeof v === "number" ? String(v) : "");
export const titleOf = (message: string): string => {
  const line = message.split("\n").find((l) => l.trim() !== "")?.trim() ?? "";
  return line.length <= TITLE_MAX ? line : `${line.slice(0, TITLE_MAX).replace(/\s+\S*$/, "")}…`;
};

/** The project someone means, among the ones they may see. */
export const findProject = (all: ReadonlyArray<Project>, said: string): Project | undefined => {
  const wanted = said.replace(/\/+$/, "");
  return (
    all.find((p) => p.id === wanted) ??
    all.find((p) => p.path === wanted) ??
    all.filter((p) => wanted.startsWith(`${p.path}/`)).toSorted((a, b) => b.path.length - a.path.length)[0] ??
    all.find((p) => p.name.toLowerCase() === wanted.toLowerCase())
  );
};

/** The words of a thread as a conversation. */
export const spoken = (events: ReadonlyArray<ThreadEvent>): string => {
  const out: Array<{ who: string; text: string }> = [];
  for (const { body } of events) {
    if (body.type === "user-message") out.push({ who: "Asked", text: body.text });
    else if (body.type === "text-delta" && body.parentToolCallId == null) {
      const last = out.at(-1);
      if (last?.who === "Answered") last.text += body.text;
      else out.push({ who: "Answered", text: body.text });
    }
  }
  return out.map((m) => `${m.who}:\n${m.text.trim()}`).join("\n\n");
};

export const callOutsideTool = async (world: OutsideWorld, log: OutsideLog, agent: OutsideAgent, name: string, input: Readonly<Record<string, unknown>>): Promise<McpAnswer> => {
  const mode: PermissionMode = agent.permission === "own" ? "auto" : "ask";
  const mine = (id: string): boolean => agent.projectIds === null || agent.projectIds.includes(id);
  const allowed = async (): Promise<ReadonlyArray<Project>> => (await world.projects()).filter((p) => mine(p.id) && p.archivedAt === undefined);
  const project = async (): Promise<Project | McpAnswer> => {
    const all = await allowed();
    return findProject(all, word(input.project)) ?? no(all.length === 0 ? "The owner gave you no project yet." : `There is no such project. These are open to you: ${all.map((p) => p.name).join(", ")}.`);
  };
  const thread = async (): Promise<Thread | McpAnswer> => {
    const found = await world.thread(word(input.thread));
    return found !== undefined && mine(found.projectId) ? found : no("There is no such thread, or it is in a project that is not open to you.");
  };

  switch (name) {
    case "list_projects": {
      const all = await allowed();
      return all.length === 0 ? no("The owner gave you no project yet.") : { text: all.map((p) => `${p.name}  ${p.id}  ${p.path}`).join("\n") };
    }
    case "list_threads": {
      const p = await project();
      if ("text" in p) return p;
      const all = (await world.threads(p.id)).slice(0, LIST_MAX);
      return { text: all.length === 0 ? "No threads yet." : all.map((t) => `${t.id}  ${t.title}${t.status === "idle" ? "" : t.status === "running" ? "  (working)" : "  (waits for the owner)"}`).join("\n") };
    }
    case "read_thread": {
      const t = await thread();
      if ("text" in t) return t;
      const turns = Math.min(100, Math.max(1, Math.trunc(Number(input.messages ?? READ_TURNS)) || READ_TURNS));
      const text = spoken(await world.words(t.id, turns));
      return { text: `${t.title}\n\n${text === "" ? "Nothing was said yet." : text.length <= TEXT_MAX ? text : `…${text.slice(-TEXT_MAX)}`}` };
    }
    case "list_cards": {
      const p = await project();
      if ("text" in p) return p;
      const cards = await world.cards(p.id);
      return { text: cards.length === 0 ? "The board is empty." : cards.map((c) => `${c.id}  [${c.column}]  ${c.title}`).join("\n") };
    }
    case "read_card": {
      const p = await project();
      if ("text" in p) return p;
      const card = (await world.cards(p.id)).find((c) => c.id === word(input.card));
      return card === undefined ? no("There is no such card on this board.") : { text: `${card.title}\n[${card.column}]\n\n${card.description}` };
    }
    case "start_thread": {
      const p = await project();
      if ("text" in p) return p;
      const text = word(input.message);
      const wanted = word(input.agent);
      const by = wanted === "" ? undefined : world.agents().find((a) => a.id === wanted);
      if (wanted !== "" && by === undefined) return no(`That agent is not here. These are: ${world.agents().map((a) => a.id).join(", ")}.`);
      const title = titleOf(word(input.title) || text);
      const { threadId, turnId } = await world.start({ projectId: p.id, title, text, agent: by?.id, permissionMode: mode });
      log.sent(threadId, turnId, title, true);
      return { text: `Started thread ${threadId} (“${title}”) in ${p.name}. Call wait_for_answer with it for the result.` };
    }
    case "send_message": {
      const t = await thread();
      if ("text" in t) return t;
      if (log.ownTurn(t.id) === undefined) return no("You can write only in threads you started yourself.");
      if (t.status !== "idle") return no("It still works on your last message. Call wait_for_answer first.");
      // The owner may have given the thread more freedom since than this agent has.
      if (t.sandbox === "off" || (mode === "ask" && t.permissionMode === "auto")) return no("The owner gave this thread more freedom than you have, so you cannot write in it any more. Start a new one.");
      const { turnId } = await world.send(t.id, word(input.message));
      log.sent(t.id, turnId, t.title, false);
      return { text: "Sent. Call wait_for_answer for the result." };
    }
    case "wait_for_answer": {
      const t = await thread();
      if ("text" in t) return t;
      const turnId = log.ownTurn(t.id);
      if (turnId === undefined) return no("You did not start this thread. read_thread reads it.");
      const until = Date.now() + WAIT_MS;
      for (;;) {
        const { state, answer } = await world.turn(t.id, turnId);
        if (state === "waiting") return { text: "It waits for the owner: a step needs their yes in Aftermath. Tell your user, and call wait_for_answer again later.", going: "owner" };
        if (state === "running") {
          if (Date.now() >= until) return { text: "It still works. Call wait_for_answer again.", going: "work" };
          await new Promise((r) => setTimeout(r, LOOK_MS));
          continue;
        }
        log.answered(turnId);
        if (state === "failed") return no(`It stopped with an error.${answer === null ? "" : `\n\n${answer}`}`);
        if (state === "stopped") return { text: `The owner stopped it.${answer === null ? "" : `\n\nUntil then:\n${answer}`}` };
        return { text: answer ?? "It finished without a word." };
      }
    }
    case "add_card": {
      const p = await project();
      if ("text" in p) return p;
      const title = word(input.title);
      const { id } = await world.addCard({ projectId: p.id, title, description: word(input.description), permissionMode: mode, madeBy: agent.name });
      log.card(p.name);
      return { text: `Added card ${id} to the Backlog of ${p.name}.` };
    }
    default:
      return no("There is no such tool.");
  }
};
