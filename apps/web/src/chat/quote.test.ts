import { describe, expect, it } from "vite-plus/test";
import { splitQuote, withQuote } from "./quote";

describe("a quoted reply", () => {
  it("comes back as it was sent", () => {
    const sent = withQuote("three small roundings\n\nadd up", "Only for carts?\nOr more?");
    expect(sent).toBe("> three small roundings\n> add up\n\nOnly for carts?\nOr more?");
    expect(splitQuote(sent)).toEqual({ quote: "three small roundings\nadd up", text: "Only for carts?\nOr more?" });
  });
  it("leaves a message without one alone", () => {
    expect(splitQuote("a > b")).toEqual({ quote: null, text: "a > b" });
    expect(splitQuote("> only a quote")).toEqual({ quote: null, text: "> only a quote" });
  });
});
