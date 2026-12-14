import { TEAM_ERROR_WORDS, TeamRequestFailed, TeamRpcs, TeamsView } from "@aftermath/contracts";
import { Effect, Schema, Stream } from "effect";
import { AuthService } from "../auth/auth-service.js";
import { readHostProjects } from "../remote/host-projects.js";
import { LinkManager } from "../remote/link-manager.js";
import { dbBoundary } from "./chat.js";

/*
 * Settings › Organization: the account's teams through the auth Worker (`cloud/teams.ts`). Each RPC
 * is one Worker call as the signed-in account; the Worker decides who may do what (it checks the
 * caller's permissions), and its refusal comes back in its own words.
 */

type Answer = { readonly status: number; readonly body: unknown } | undefined;

const seg = (s: string): string => encodeURIComponent(s);

/** The Worker's error, in Settings' words when it is a known code. */
export const refusalOf = (answer: { readonly status: number; readonly body: unknown }): TeamRequestFailed => {
  const body = answer.body as { error?: unknown; error_description?: unknown } | null;
  const code = typeof body?.error === "string" ? body.error : "";
  const described = typeof body?.error_description === "string" ? body.error_description : "";
  const message = TEAM_ERROR_WORDS[code] ?? (described !== "" ? described : answer.status === 403 ? TEAM_ERROR_WORDS.forbidden! : `The organization's server answered ${answer.status}.`);
  return new TeamRequestFailed({ reason: "refused", status: answer.status, message });
};

const unavailable = new TeamRequestFailed({ reason: "unavailable", status: 0, message: "Aftermath's server could not be reached. Try again." });
const notSignedIn = new TeamRequestFailed({ reason: "not-signed-in", status: 0, message: "Sign in to Aftermath to see your organizations." });

/** A 2xx answer, or the failure it is. */
const ok = (answer: Answer, signedIn: boolean): Effect.Effect<{ readonly status: number; readonly body: unknown }, TeamRequestFailed> =>
  answer === undefined ? Effect.fail(signedIn ? unavailable : notSignedIn) : answer.status >= 200 && answer.status < 300 ? Effect.succeed(answer) : Effect.fail(refusalOf(answer));

const decodeTeams = Schema.decodeUnknownOption(Schema.Struct({ teams: TeamsView.fields.teams, invites: TeamsView.fields.invites }));

export const teamHandlersLayer = TeamRpcs.toLayer(
  Effect.gen(function* () {
    const auth = yield* AuthService;
    const links = yield* LinkManager;
    const signedIn = Stream.runHead(auth.state).pipe(Effect.map((s) => (s._tag === "Some" ? s.value : null)));
    const request = (method: "GET" | "POST" | "PUT" | "DELETE", path: string, body?: unknown) =>
      Effect.gen(function* () {
        const state = yield* signedIn;
        if (state?.signedIn !== true) return yield* Effect.fail(notSignedIn);
        return yield* ok(yield* auth.teamsRequest(method, path, body), true);
      });
    return {
      GetTeams: () =>
        Effect.gen(function* () {
          const state = yield* signedIn;
          if (state?.signedIn !== true) return null;
          const answer = yield* ok(yield* auth.teamsRequest("GET", "/cloud/teams"), true);
          const decoded = decodeTeams(answer.body);
          if (decoded._tag === "None") return yield* Effect.fail(unavailable);
          return { email: state.email, ...decoded.value };
        }).pipe(dbBoundary("GetTeams")),
      ListTeamProjects: ({ teamId }) =>
        Effect.gen(function* () {
          const state = yield* signedIn;
          if (state?.signedIn !== true) return yield* Effect.fail(notSignedIn);
          const hosts = yield* auth.cloudHosts;
          if (hosts === undefined) return yield* Effect.fail(unavailable);
          const mine = hosts.filter((h) => h.teamId === teamId);
          const read = yield* Effect.forEach(
            mine,
            (h) =>
              links.link(h.hostId).pipe(
                Effect.flatMap((link) => Effect.promise(() => readHostProjects(link))),
                Effect.orElseSucceed(() => undefined),
                Effect.map((projects) => ({ host: h, projects })),
              ),
            { concurrency: 4 },
          );
          return {
            projects: read.flatMap(({ host, projects }) => (projects ?? []).map((p) => ({ hostId: host.hostId, hostName: host.name, ...p }))),
            unreachable: read.filter((r) => r.projects === undefined).map((r) => r.host.name),
          };
        }).pipe(dbBoundary("ListTeamProjects")),
      InviteToTeam: ({ teamId, email, role, projects }) =>
        request("POST", `/cloud/teams/${seg(teamId)}/invites`, { email, role, projects }).pipe(
          Effect.map((a) => ({ sent: (a.body as { sent?: unknown } | null)?.sent === true })),
          dbBoundary("InviteToTeam"),
        ),
      ResendTeamInvite: ({ teamId, inviteId }) =>
        request("POST", `/cloud/teams/${seg(teamId)}/invites/${seg(inviteId)}/resend`).pipe(Effect.asVoid, dbBoundary("ResendTeamInvite")),
      WithdrawTeamInvite: ({ teamId, inviteId }) =>
        request("DELETE", `/cloud/teams/${seg(teamId)}/invites/${seg(inviteId)}`).pipe(Effect.asVoid, dbBoundary("WithdrawTeamInvite")),
      AnswerTeamInvite: ({ inviteId, accept }) =>
        request("POST", `/cloud/invites/${seg(inviteId)}/${accept ? "accept" : "decline"}`).pipe(Effect.asVoid, dbBoundary("AnswerTeamInvite")),
      SetTeamMemberRole: ({ teamId, accountId, role }) =>
        request("PUT", `/cloud/teams/${seg(teamId)}/members/${seg(accountId)}`, { role }).pipe(Effect.asVoid, dbBoundary("SetTeamMemberRole")),
      RemoveTeamMember: ({ teamId, accountId }) =>
        request("DELETE", `/cloud/teams/${seg(teamId)}/members/${seg(accountId)}`).pipe(Effect.asVoid, dbBoundary("RemoveTeamMember")),
    };
  }),
);
