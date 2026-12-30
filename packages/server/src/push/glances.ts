import type { Glance } from "@aftermath/contracts";
import { Context, Effect, Layer } from "effect";

/** Who asks what runs now. */
export interface GlanceReader {
  readonly deviceId: string;
  readonly accountId: string;
  readonly isOwner: boolean;
}
export interface GlancesShape {
  read: (reader: GlanceReader) => Effect.Effect<Glance | null>;
}

/** What runs now, as one phone may see it; set once the notifier runs (null until then). */
export class Glances extends Context.Service<Glances, GlancesShape>()("aftermath/Glances") {}
export const glancesLayer = Layer.sync(Glances, (): GlancesShape => ({ read: () => Effect.succeed(null) }));
