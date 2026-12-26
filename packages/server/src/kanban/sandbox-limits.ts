/*
 * The card sandbox's limits that are by design, told to every implement and review run so they are
 * not reported as Harness problems (`board_report_problem`).
 *
 * Harness 2026-12-14: setuid tools and the app/Electron kept being reported. AFT-542 (2026-12-16):
 * a review tried the iPhone app's simulator build (`xcodebuild -sdk iphonesimulator` needs
 * CoreSimulator's XPC services, which the seatbelt does not reach, and opening them would let a
 * sandboxed command run outside it), and a card looked for the server log and the board's database
 * in the app's data dir, which is read denied whole (it holds credentials, R9-1). The server's log
 * lives outside it since AFT-524, and the board's state is the board tools' to answer. AFT-597:
 * Docker's socket stays outside (a container can mount the owner's home), said plainly with the
 * Test stage as the place it runs; unix sockets under the worktree and the temp dir are open.
 */

/** What cannot run in the sandbox, by design. */
const CANNOT_RUN =
  "setuid tools such as /bin/ps cannot run (tests that need them skip themselves here: name the skipped ones in your summary); the app or Electron cannot launch; and the iOS Simulator is out of reach (xcodebuild for a simulator, simctl, the iPhone app's e2e); Docker is out of reach too (its socket, docker.sock, stays outside the sandbox: docker build, docker compose and containerised tests run in the Test stage only when the project has “Run the test suite outside the sandbox” on (Board → Tests); otherwise the Test stage is sandboxed too and Docker fails there the same way). Unix sockets under the worktree and the sandbox's temp dir work (a test runner's or dev server's IPC)";

/** What cannot be read, by design, and where the same facts are instead (AFT-543: split by run kind). */
const CANNOT_READ_BASE =
  "The app's data dir (~/Library/Application Support/Aftermath: the board's database, settings and accounts) cannot be read; the server's log is ~/Library/Logs/Aftermath/server.log";
const CANNOT_READ_IMPLEMENT = `${CANNOT_READ_BASE}, and the board's state comes from the board tools (board_card_status, board_slots) when available.`;
const CANNOT_READ_REVIEW = `${CANNOT_READ_BASE}; the board's state is not available to a review.`;

/**
 * AFT-600: a worktree's node_modules mirrors the checkout's: `pnpm add` fails over it (BRO-16's
 * ERR_PNPM_ENOENT), and `board_install_dependencies` installs instead.
 */
const DEPENDENCIES =
  "The worktree's node_modules mirrors the project checkout's, so never run `pnpm add` or `pnpm install` here (sandboxed they fail; unsandboxed they would change the project checkout): to add or change a dependency, edit the package.json and call board_install_dependencies (it installs in this worktree outside the sandbox and updates pnpm-lock.yaml).";

/** The implement run's paragraph: `board_run_e2e` runs what cannot run here. */
export const IMPLEMENT_SANDBOX_LIMITS = `If this thread is sandboxed, these limits are by design, not problems to report: ${CANNOT_RUN}. Use board_run_e2e to run the e2e tests and checks your change affects outside the sandbox (the simulator build and swift test for apps/ios changes included). ${DEPENDENCIES} ${CANNOT_READ_IMPLEMENT}`;

/** The review run's paragraph: it has no `board_run_e2e`; the Test stage runs those after review. */
export const REVIEW_SANDBOX_LIMITS = `If this thread is sandboxed, these limits are by design, not problems to report: ${CANNOT_RUN}; the Test stage runs those after the review, so judge that part from the code. ${CANNOT_READ_REVIEW}`;
