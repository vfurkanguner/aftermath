/** The composer's "This Mac is busy" (Mac-busy.dc.html): agents slow this Mac, and what can be done about it. */
export const MAC_BUSY_COPY = {
  label: "This Mac is busy",
  one: "1 agent is slowing this Mac",
  many: "{n} agents are slowing this Mac",
  goesOne: "Move it to Aftermath Cloud",
  goesAll: "Move them to Aftermath Cloud",
  goesOneOf: "1 of them can move to Aftermath Cloud",
  goesSome: "{k} of them can move to Aftermath Cloud",
  /** Nothing can move: why. */
  simulatorOne: "It uses the simulator, so it stays on this Mac",
  simulator: "They use the simulator, so they stay on this Mac",
  boardOne: "The board runs it on this Mac",
  board: "The board runs them on this Mac",
  /** A cloud host is there, but it can't be used now. */
  awayOne: "Aftermath Cloud can't take it right now",
  away: "Aftermath Cloud can't take them right now",
  staysOne: "It has to stay on this Mac",
  stays: "They have to stay on this Mac",
  move: "Move to Cloud",
  fewer: "Run fewer at once",
  /** After "Run fewer at once": the board's limit; what runs now is not stopped. */
  fewerDone: "The board now starts at most {n} cards at once",
  fewerDoneOne: "The board now starts one card at a time",
  dismiss: "Not now",
} as const;
