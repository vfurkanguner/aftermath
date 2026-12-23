import {
  CreatedTeam,
  inviteLinkToken,
  parseOrgLogoDataUrl,
  TEAM_ERROR_WORDS,
  TeamInviteLink,
  TeamInviteLinkPreview,
  TeamRequestFailed,
  TeamRpcs,
  TeamsView,
} from "@aftermath/contracts";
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
const decodeLink = Schema.decodeUnknownOption(Schema.Struct({ inviteLink: TeamInviteLink }));
const decodePreview = Schema.decodeUnknownOption(TeamInviteLinkPreview);
const decodeCreated = Schema.decodeUnknownOption(Schema.Struct({ team: CreatedTeam }));
/** The Worker's own limit on a name (`validName`). */
const TEAM_NAME_MAX = 100;
const decodeJoined = Schema.decodeUnknownOption(Schema.Struct({ member: Schema.Struct({ teamId: Schema.String }) }));

/** A 2xx answer whose body this version cannot read: logged with its status and top-level keys. */
const unreadable = (op: string, answer: { readonly status: number; readonly body: unknown }) =>
  Effect.logWarning(
    `teams ${op}: the auth Worker answered ${answer.status} with a body this version cannot read (keys: ${
      answer.body !== null && typeof answer.body === "object" ? Object.keys(answer.body).join(", ") || "none" : typeof answer.body
    })`,
  ).pipe(
    Effect.as(
      new TeamRequestFailed({
        reason: "refused",
        status: answer.status,
        message: "Aftermath's server answered in a way this version can't read. Update Aftermath, then try again.",
      }),
    ),
  );

/** A refusal made here, before the Worker is asked. */
const refusedHere = (message: string) => new TeamRequestFailed({ reason: "refused", status: 400, message });
const BAD_LINK = "That isn't an Aftermath invite link.";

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
      // P8e: Create an organization (and Settings' "Move to the cloud") make it in the cloud first.
      CreateTeam: ({ name }) =>
        Effect.gen(function* () {
          const trimmed = name.trim();
          if (trimmed === "") return yield* Effect.fail(refusedHere("Name the organization."));
          if (trimmed.length > TEAM_NAME_MAX) return yield* Effect.fail(refusedHere(`Up to ${TEAM_NAME_MAX} characters.`));
          const answer = yield* request("POST", "/cloud/teams", { name: trimmed });
          const decoded = decodeCreated(answer.body);
          // 2026-12-23: the server answered, in a shape this version does not read: said so (and
          // logged), never "could not be reached".
          if (decoded._tag === "None") return yield* Effect.fail(yield* unreadable("CreateTeam", answer));
          return { teamId: decoded.value.team.teamId, name: decoded.value.team.name };
        }).pipe(dbBoundary("CreateTeam")),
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
      // P8c: the logo is checked here too (type, bytes, size) before it leaves this Mac.
      SetTeamLogo: ({ teamId, logo }) =>
        Effect.gen(function* () {
          if (logo === null) {
            yield* request("DELETE", `/cloud/teams/${seg(teamId)}/logo`);
            return { logo: null };
          }
          const parts = parseOrgLogoDataUrl(logo);
          if (parts === null) return yield* Effect.fail(refusedHere(TEAM_ERROR_WORDS.logo_invalid!));
          yield* request("PUT", `/cloud/teams/${seg(teamId)}/logo`, parts);
          return { logo };
        }).pipe(dbBoundary("SetTeamLogo")),
      CreateTeamInviteLink: ({ teamId, role, days }) =>
        Effect.gen(function* () {
          const answer = yield* request("POST", `/cloud/teams/${seg(teamId)}/invite-link`, { role, days });
          const decoded = decodeLink(answer.body);
          if (decoded._tag === "None") return yield* Effect.fail(unavailable);
          return decoded.value.inviteLink;
        }).pipe(dbBoundary("CreateTeamInviteLink")),
      RevokeTeamInviteLink: ({ teamId }) =>
        request("DELETE", `/cloud/teams/${seg(teamId)}/invite-link`).pipe(Effect.asVoid, dbBoundary("RevokeTeamInviteLink")),
      PreviewTeamInviteLink: ({ link }) =>
        Effect.gen(function* () {
          const token = inviteLinkToken(link);
          if (token === null) return yield* Effect.fail(refusedHere(BAD_LINK));
          const answer = yield* request("GET", `/cloud/invites/link/${token}`);
          const decoded = decodePreview(answer.body);
          if (decoded._tag === "None") return yield* Effect.fail(unavailable);
          return decoded.value;
        }).pipe(dbBoundary("PreviewTeamInviteLink")),
      JoinTeamByLink: ({ link }) =>
        Effect.gen(function* () {
          const token = inviteLinkToken(link);
          if (token === null) return yield* Effect.fail(refusedHere(BAD_LINK));
          const answer = yield* request("POST", `/cloud/invites/link/${token}/accept`);
          const decoded = decodeJoined(answer.body);
          if (decoded._tag === "None") return yield* Effect.fail(unavailable);
          return { teamId: decoded.value.member.teamId };
        }).pipe(dbBoundary("JoinTeamByLink")),
    };
  }),
);
