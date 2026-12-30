import { AutomationRpcs } from "@aftermath/contracts";
import { Effect } from "effect";
import { Automations } from "../automations/service.js";
import { dbBoundary, dbBoundaryStream } from "./chat.js";

/** What starts automations from outside: the owner's only, as scheduled tasks are. */
export const automationHandlersLayer = AutomationRpcs.toLayer(
  Effect.gen(function* () {
    const automations = yield* Automations;
    return {
      WatchArrivals: () => automations.watch.pipe(dbBoundaryStream("WatchArrivals")),
      AnswerArrivals: ({ ids, start }) => automations.answer(ids, start).pipe(dbBoundary("AnswerArrivals")),
      ReadEventSources: ({ projectId }) => automations.sources(projectId).pipe(dbBoundary("ReadEventSources")),
      ConnectSlack: () => automations.connectSlack.pipe(dbBoundary("ConnectSlack")),
      MakeWebhook: () => automations.makeWebhook.pipe(dbBoundary("MakeWebhook")),
      NewWebhookSecret: ({ hookId }) => automations.newSecret(hookId).pipe(dbBoundary("NewWebhookSecret")),
      DropWebhook: ({ hookId }) => automations.dropWebhook(hookId).pipe(dbBoundary("DropWebhook")),
      ReadWebhookCall: ({ hookId }) => automations.readCall(hookId).pipe(dbBoundary("ReadWebhookCall")),
    };
  }),
);
