import { fetchPairOffer, readToken } from "./client.js";
import { CliError } from "./config.js";
import type { CliPairOffer } from "./protocol.js";
import { encodeQr, renderQr } from "./qr.js";
import type { Ctx } from "./status.js";

/*
 * `aftermath pair`: the running server's current pair link and one-time claim code, and the link
 * as a terminal QR code. Read from the server (`GET /cli/pair`), never from its logs; `--new`
 * makes a new code (`POST /cli/pair`), the old one stops working.
 */

export const pairOffer = async (ctx: Ctx, fresh: boolean): Promise<CliPairOffer> =>
  fetchPairOffer(ctx.sys.fetch, ctx.settings.port, readToken(ctx.secretsDir), fresh);

export const pairText = (offer: CliPairOffer, qr: boolean): string => {
  switch (offer.state) {
    case "offer": {
      const minutes = Math.max(0, Math.round((Date.parse(offer.expiresAt) - Date.now()) / 60_000));
      return [
        "On a Mac signed in to your account: Machines → Add a machine → Own server, and paste:",
        "",
        `  ${offer.link}`,
        "",
        `Claim code ${offer.code} (one use, good for ${minutes} more minutes; aftermath pair --new for a new one)`,
        ...(qr ? ["", renderQr(encodeQr(offer.link))] : []),
      ].join("\n");
    }
    case "claimed":
      return `This server is already paired${offer.account === null ? "" : ` with ${offer.account.name} <${offer.account.email}>`}.`;
    case "no-endpoint":
    case "starting":
      throw new CliError(offer.message);
  }
};
