import { type Bot, BotFailed, BotRpcs } from "@aftermath/contracts";
import { Effect, Option, Stream } from "effect";
import { SqlClient } from "effect/sql";
import { AuthService } from "../auth/auth-service.js";
import { Bots } from "../bots/service.js";
import { ownerName } from "../bots/store.js";
import { currentRemote } from "../remote/caller.js";
import { RemoteAccessRegistry } from "../remote/registry.js";

/*
 * Bots: the owner's (owner-remote in the access table). Someone a bot is shared with sees that one,
 * without what is only its owner's, while they have its project.
 */
const forGuest = (bots: ReadonlyArray<Bot>, accountId: string, projects: ReadonlySet<string>, owner: string): ReadonlyArray<Bot> =>
  bots.flatMap((b) => {
    const me = b.people.find((p) => p.accountId === accountId);
    if (me === undefined || !projects.has(b.projectId)) return [];
    return [{ ...b, job: "", personality: "", memory: [], starts: [], setup: { ...b.setup, step: "done", tried: null, backlog: 0, problem: null }, people: [me], github: false, keys: [], keyWish: null, macOff: { works: false, needs: null }, owner: { name: owner } }];
  });
const broken = (rpc: string) => Effect.logError(`[server] ${rpc}: a database error`).pipe(Effect.andThen(Effect.fail(new BotFailed({ reason: "db", message: "" }))));
const boundary =
  (rpc: string) =>
  <A>(effect: Effect.Effect<A, BotFailed>): Effect.Effect<A, BotFailed> =>
    effect.pipe(Effect.catchDefect(() => broken(rpc)));

export const botHandlersLayer = BotRpcs.toLayer(
  Effect.gen(function* () {
    const bots = yield* Bots;
    const auth = yield* Effect.serviceOption(AuthService);
    const registry = yield* RemoteAccessRegistry;
    const sql = yield* SqlClient.SqlClient;
    return {
      WatchBots: () =>
        Stream.unwrap(
          Effect.gen(function* () {
            const caller = yield* currentRemote;
            if (caller === undefined || caller.isOwner) return bots.watch;
            const signedIn = Option.isSome(auth) ? yield* auth.value.owner.pipe(Effect.orElseSucceed(() => Option.none())) : Option.none();
            const owner = Option.isSome(signedIn) && signedIn.value.name.trim() !== "" ? signedIn.value.name : yield* Effect.provideService(ownerName, SqlClient.SqlClient, sql);
            return Stream.zipLatestWith(bots.watch, registry.watchGrants(caller.accountId, false), (all, projects) => forGuest(all, caller.accountId, projects, owner));
          }),
        ).pipe(Stream.catchDefect(() => Stream.fromEffect(broken("WatchBots")))),
      CreateBot: (p) => bots.create(p).pipe(boundary("CreateBot")),
      SetBotWishes: ({ botId, wishes }) => bots.setWishes(botId, wishes).pipe(boundary("SetBotWishes")),
      NameBot: ({ botId, name }) => bots.name(botId, name).pipe(boundary("NameBot")),
      SetBotLook: ({ botId, look, keep }) => bots.setLook(botId, look, keep).pipe(boundary("SetBotLook")),
      CheckBotGithub: ({ botId }) => bots.checkGithub(botId).pipe(boundary("CheckBotGithub")),
      TellBot: ({ botId, text }) => bots.tell(botId, text).pipe(boundary("TellBot")),
      TryBot: ({ botId }) => bots.tryOut(botId).pipe(boundary("TryBot")),
      StartBot: ({ botId }) => bots.start(botId).pipe(boundary("StartBot")),
      AnswerBotBacklog: ({ botId, sort }) => bots.backlog(botId, sort).pipe(boundary("AnswerBotBacklog")),
      StartBotWork: ({ botId, number }) => bots.startWork(botId, number).pipe(boundary("StartBotWork")),
      UpdateBot: ({ botId, ...p }) => bots.update(botId, p).pipe(boundary("UpdateBot")),
      AddBotStart: ({ botId, timezone, start }) => bots.addStart(botId, timezone, start).pipe(boundary("AddBotStart")),
      RemoveBotStart: ({ botId, startId }) => bots.removeStart(botId, startId).pipe(boundary("RemoveBotStart")),
      AddBotMemory: ({ botId, text }) => bots.addMemory(botId, text).pipe(boundary("AddBotMemory")),
      RemoveBotMemory: ({ botId, memoryId }) => bots.removeMemory(botId, memoryId).pipe(boundary("RemoveBotMemory")),
      AnswerBotMemory: ({ botId, memoryId, keep }) => bots.answerMemory(botId, memoryId, keep).pipe(boundary("AnswerBotMemory")),
      ReadBotUsage: ({ botId, timezone }) => bots.usage(botId, timezone).pipe(boundary("ReadBotUsage")),
      ListBotPeople: ({ botId }) => bots.people(botId).pipe(boundary("ListBotPeople")),
      // Written first, then what they have open of it ends.
      SetBotPerson: ({ botId, accountId, can }) =>
        bots.setPerson(botId, accountId, can).pipe(
          Effect.tap((bot) => (can === null ? registry.endThreadFor(bot.threadId, accountId) : Effect.void)),
          boundary("SetBotPerson"),
        ),
      WatchVaultKeys: () => bots.watchKeys.pipe(Stream.catchDefect(() => Stream.fromEffect(broken("WatchVaultKeys")))),
      AddVaultKey: (p) => bots.addKey(p).pipe(boundary("AddVaultKey")),
      ReplaceVaultKey: ({ keyId, secret }) => bots.replaceKey(keyId, secret).pipe(boundary("ReplaceVaultKey")),
      RemoveVaultKey: ({ keyId }) => bots.removeKey(keyId).pipe(boundary("RemoveVaultKey")),
      SetBotKey: ({ botId, keyId, on }) => bots.setKey(botId, keyId, on).pipe(boundary("SetBotKey")),
      DropBotKeyWish: ({ botId }) => bots.dropWish(botId).pipe(boundary("DropBotKeyWish")),
      DeleteBot: ({ botId }) => bots.remove(botId).pipe(boundary("DeleteBot")),
    };
  }),
);
