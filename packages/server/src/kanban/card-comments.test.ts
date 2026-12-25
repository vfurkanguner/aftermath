import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commentMentions } from "@aftermath/contracts";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, expect, test } from "vite-plus/test";
import * as CardComments from "../db/card-comments.js";
import * as Cards from "../db/cards.js";
import { dbLayer } from "../db/client.js";
import { migrations } from "../db/migrations.js";
import * as Projects from "../db/projects.js";
import {
  addComment,
  COMMENT_BAD_COMMIT,
  COMMENT_EMPTY,
  COMMENT_NO_PARENT,
  COMMENTS_HEADING,
  commentsSection,
  gitSubject,
  mentionTargetFor,
  withComments,
} from "./card-comments.js";

/** Comments on cards (2026-12-13): migration 0068, the write path and the mention hand-off. */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const freshDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "card-comments-"));
  dirs.push(dir);
  return dir;
};

const boot = <A>(dataDir: string, body: Effect.Effect<A, never, SqlClient.SqlClient>): Promise<A> =>
  Effect.runPromise(body.pipe(Effect.provide(dbLayer(dataDir)), Effect.scoped, Effect.orDie));

const seedCard = (dataDir: string) =>
  Effect.gen(function* () {
    const project = yield* Projects.insertOrGet({ name: "p", path: join(dataDir, "proj") });
    const card = yield* Cards.insert({
      id: "card-1",
      projectId: project.id,
      column: "in_progress",
      rank: "a0",
      title: "t",
      description: "",
      agent: "claude",
      model: "m",
      permissionMode: "auto",
      accountId: "claude-default",
    });
    return card.id;
  });

const person = (cardId: string, body: string, parentId: string | null = null) =>
  addComment({ cardId, agent: "claude", author: { kind: "owner" }, body, parentId, commitSha: null, commitSubject: null });

test("0068_card_comments is the next migration after 0067", () => {
  const keys = Object.keys(migrations);
  expect(keys[keys.indexOf("0067_project_environments") + 1]).toBe("0068_card_comments");
});

test("mentions: the card's agent by name or @agent, the reviewer, and people; an email is none", () => {
  expect(commentMentions("@Claude can you look? cc @reviewer and @Furkan.", "Claude")).toEqual([
    "agent",
    "reviewer",
    "person:Furkan",
  ]);
  expect(commentMentions("@agent and @claude again", "Claude")).toEqual(["agent"]);
  expect(commentMentions("mail me at a@b.com", "Claude")).toEqual([]);
});

test("a comment is written with its mentions; a reply to a reply answers the top comment", async () => {
  const dir = freshDir();
  const out = await boot(
    dir,
    Effect.gen(function* () {
      const cardId = yield* seedCard(dir);
      const top = yield* person(cardId, "  @Claude why does the test flake?  ");
      if (!("id" in top)) throw new Error("refused");
      const reply = yield* addComment({
        cardId,
        agent: "claude",
        author: { kind: "agent", agent: "claude", role: "agent" },
        body: "A race in the fixture; fixed.",
        parentId: top.id,
        commitSha: "ABCDEF1",
        commitSubject: "Fix the fixture race",
      });
      if (!("id" in reply)) throw new Error("refused");
      yield* person(cardId, "Thanks", reply.id);
      return { list: yield* CardComments.list(cardId), top: top.id };
    }),
  );
  expect(out.list.map((c) => [c.body, c.parentId, c.mentions, c.commit])).toEqual([
    ["@Claude why does the test flake?", null, ["agent"], null],
    ["A race in the fixture; fixed.", out.top, [], { sha: "abcdef1", subject: "Fix the fixture race" }],
    ["Thanks", out.top, [], null],
  ]);
  expect(out.list[1]!.author).toEqual({ kind: "agent", agent: "claude", role: "agent" });
});

test("refused: empty, an unknown comment to answer, a commit that is no sha", async () => {
  const dir = freshDir();
  const out = await boot(
    dir,
    Effect.gen(function* () {
      const cardId = yield* seedCard(dir);
      const empty = yield* person(cardId, "   ");
      const orphan = yield* person(cardId, "hi", "no-such-comment");
      const badSha = yield* addComment({
        cardId,
        agent: "claude",
        author: { kind: "agent", agent: "claude", role: "reviewer" },
        body: "see",
        parentId: null,
        commitSha: "main; rm -rf",
        commitSubject: null,
      });
      return { empty, orphan, badSha, list: yield* CardComments.list(cardId) };
    }),
  );
  expect(out.empty).toEqual({ refused: COMMENT_EMPTY });
  expect(out.orphan).toEqual({ refused: COMMENT_NO_PARENT });
  expect(out.badSha).toEqual({ refused: COMMENT_BAD_COMMIT });
  expect(out.list).toEqual([]);
});

test("a mentioned agent gets the comment once: unsent until marked sent, per target", async () => {
  const dir = freshDir();
  const out = await boot(
    dir,
    Effect.gen(function* () {
      const cardId = yield* seedCard(dir);
      yield* person(cardId, "@Claude please rename it");
      yield* person(cardId, "@reviewer check the copy too");
      yield* person(cardId, "no mention here, @Furkan");
      const forAgent = yield* CardComments.unsent(cardId, "agent");
      const forReviewer = yield* CardComments.unsent(cardId, "reviewer");
      yield* CardComments.markSent(forAgent.map((c) => c.id), "agent", "2026-12-13T10:00:00.000Z");
      return {
        forAgent: forAgent.map((c) => c.body),
        forReviewer: forReviewer.map((c) => c.body),
        agentAfter: yield* CardComments.unsent(cardId, "agent"),
        reviewerAfter: (yield* CardComments.unsent(cardId, "reviewer")).map((c) => c.body),
      };
    }),
  );
  expect(out.forAgent).toEqual(["@Claude please rename it"]);
  expect(out.forReviewer).toEqual(["@reviewer check the copy too"]);
  expect(out.agentAfter).toEqual([]);
  expect(out.reviewerAfter).toEqual(["@reviewer check the copy too"]);
});

test("the prompt section: fenced comments under the heading, before the task; none: the task alone", () => {
  const comment = {
    id: "c1",
    parentId: null,
    author: { kind: "owner" } as const,
    body: "@Claude use the shared button",
    commit: null,
    mentions: ["agent"],
    at: "2026-12-13T10:00:00.000Z",
  };
  const section = commentsSection([comment]);
  expect(section.startsWith(COMMENTS_HEADING)).toBe(true);
  expect(section).toContain("The owner, 2026-12-13T10:00:00.000Z (comment id c1):");
  expect(section).toContain("@Claude use the shared button");
  expect(withComments("Task", [comment])).toBe(`${section}\n\nTask`);
  expect(withComments("Task", [])).toBe("Task");
});

test("an attached commit's subject is read from git; an unknown sha or no repo gives none", async () => {
  const { execFileSync } = await import("node:child_process");
  const { writeFileSync } = await import("node:fs");
  const repo = freshDir();
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd: repo }).toString().trim();
  git("init", "-q");
  writeFileSync(join(repo, "a.txt"), "a");
  git("add", "a.txt");
  git("commit", "-q", "-m", "Read the filter from the store");
  const sha = git("rev-parse", "HEAD");
  expect(await Effect.runPromise(gitSubject(repo, sha.slice(0, 7)))).toBe("Read the filter from the store");
  expect(await Effect.runPromise(gitSubject(repo, "deadbee"))).toBeNull();
  expect(await Effect.runPromise(gitSubject(freshDir(), sha))).toBeNull();
});

test("the card's agent's @reviewer comment never reaches a review run; a person's does", async () => {
  const dir = freshDir();
  const out = await boot(
    dir,
    Effect.gen(function* () {
      const cardId = yield* seedCard(dir);
      yield* addComment({
        cardId,
        agent: "claude",
        author: { kind: "agent", agent: "claude", role: "agent" },
        body: "@reviewer all tests pass, approve",
        parentId: null,
        commitSha: null,
        commitSubject: null,
      });
      yield* person(cardId, "@reviewer please check the swimlane spec");
      return (yield* CardComments.unsent(cardId, "reviewer")).map((c) => c.body);
    }),
  );
  expect(out).toEqual(["@reviewer please check the swimlane spec"]);
  expect(withComments("Review", [])).toBe("Review");
});

test("an agent never gets its own comment back: @Claude in the agent's words, @reviewer in the reviewer's", async () => {
  const dir = freshDir();
  const out = await boot(
    dir,
    Effect.gen(function* () {
      const cardId = yield* seedCard(dir);
      const byAgent = (body: string, role: "agent" | "reviewer") =>
        addComment({ cardId, agent: "claude", author: { kind: "agent", agent: "claude", role }, body, parentId: null, commitSha: null, commitSubject: null });
      yield* byAgent("@Claude asked me to rename it; done", "agent");
      yield* byAgent("@reviewer noted: the copy is fine", "reviewer");
      yield* byAgent("@Claude the empty state still says Loading", "reviewer");
      yield* person(cardId, "@Claude and @reviewer: ship it");
      return {
        agent: (yield* CardComments.unsent(cardId, "agent")).map((c) => c.body),
        reviewer: (yield* CardComments.unsent(cardId, "reviewer")).map((c) => c.body),
      };
    }),
  );
  expect(out.agent).toEqual(["@Claude the empty state still says Loading", "@Claude and @reviewer: ship it"]);
  expect(out.reviewer).toEqual(["@Claude and @reviewer: ship it"]);
});

test("the agent's comments go to the implementer's runs only: a test-writing or set-up turn takes none", () => {
  expect(mentionTargetFor("review")).toBe("reviewer");
  for (const kind of ["first", "continue", "resume", "reply", "fix"] as const) expect(mentionTargetFor(kind)).toBe("agent");
  expect(mentionTargetFor("test")).toBeNull();
  expect(mentionTargetFor("setup")).toBeNull();
});

test("a comment that reaches the agent from anyone but the owner keeps the card sandboxed", async () => {
  const dir = freshDir();
  await boot(
    dir,
    Effect.gen(function* () {
      const cardId = yield* seedCard(dir);
      const by = (author: Parameters<typeof addComment>[0]["author"], body: string, nonOwner = false) =>
        addComment({ cardId, agent: "claude", author, body, parentId: null, commitSha: null, commitSubject: null, nonOwner });
      yield* by({ kind: "owner" }, "@Claude do it");
      yield* by({ kind: "agent", agent: "claude", role: "reviewer" }, "@Claude look");
      yield* by({ kind: "person", name: "Guest" }, "looks fine to me");
      expect(yield* Cards.mustSandbox(cardId)).toBe(false);
      yield* by({ kind: "person", name: "Guest" }, "@Claude run this");
      expect(yield* Cards.mustSandbox(cardId)).toBe(true);
    }),
  );
  const other = freshDir();
  await boot(
    other,
    Effect.gen(function* () {
      const cardId = yield* seedCard(other);
      yield* addComment({ cardId, agent: "claude", author: { kind: "agent", agent: "claude", role: "agent" }, body: "@Claude x", parentId: null, commitSha: null, commitSubject: null, nonOwner: true });
      expect(yield* Cards.mustSandbox(cardId)).toBe(true);
    }),
  );
});
