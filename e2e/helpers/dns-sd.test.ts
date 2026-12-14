/*
 * Regression for phase-14-listener › remote-advert-retries-exhausted (card "Main is red (hidden by
 * serial)"): a signed-in host runs two guards for its own Bonjour type, the advert (`dns-sd -R`)
 * and its own discovery browse (`dns-sd -B`, packages/server/src/remote/bonjour.ts). The test saw
 * "two guards" because it counted both; the product runs one advert guard. The advert count must
 * leave the browse out, or the test kills the browse and the advert never retries.
 *
 * Runs without the app (and without `ps`, which a sandbox may refuse): `node --test e2e/helpers/dns-sd.test.ts`.
 * The snapshot is `ps -axo pid=,pgid=,command=` as macOS prints the server's guards
 * (`/bin/sh -c <guard> aftermath-dns-sd-guard /usr/bin/dns-sd <args>`, each leading its own group,
 * its `dns-sd` child and stdin reader in that group).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { advertGuardsIn, guardsIn } from "./dns-sd.ts";

const TYPE = "_aftermath-t1a2b3c4d._tcp";
const OTHER = "_aftermath-t9f8e7d6c._tcp";
const GUARD = `/bin/sh -c "$@" </dev/null 2>/dev/null 3>&- & child=$!; echo "$child" >&3; exec 3>&-; trap '' TERM INT HUP; exec 4<&0; ( cat <&4 >/dev/null; kill -KILL 0 ) & exec 4<&-; wait "$child"; kill -KILL 0 aftermath-dns-sd-guard`;
const ps = [
  `  1201  1201 ${GUARD} /usr/bin/dns-sd -R Studio Mac ${TYPE} local 52109 v=1 id=h1`,
  `  1202  1201 /usr/bin/dns-sd -R Studio Mac ${TYPE} local 52109 v=1 id=h1`,
  `  1203  1201 ${GUARD} /usr/bin/dns-sd -R Studio Mac ${TYPE} local 52109 v=1 id=h1`,
  `  1301  1301 ${GUARD} /usr/bin/dns-sd -B ${TYPE} local`,
  `  1302  1301 /usr/bin/dns-sd -B ${TYPE} local`,
  `  1401  1401 ${GUARD} /usr/bin/dns-sd -R Other Mac ${OTHER} local 52110 v=1 id=h2`,
  "",
].join("\n");

test("a signed-in host's own type has two guards: its advert's and its browse's", () => {
  assert.deepEqual(
    guardsIn(ps, TYPE).map((g) => g.pid),
    [1201, 1301],
  );
});

test("the advert guard count leaves the host's own browse of its type out", () => {
  assert.deepEqual(advertGuardsIn(ps, TYPE), [1201]);
});
