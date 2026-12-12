import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";
import { checkState, emailOffered, emailToSend, startCopy, webProviders } from "./sign-in-model";
import { SignInPanel, type SignInPanelProps } from "./sign-in-screens";

const noop = () => undefined;
const props = (over: Partial<SignInPanelProps> = {}): SignInPanelProps => ({
  screen: { kind: "start" },
  options: {},
  invite: null,
  state: { signedIn: false, name: null, email: null, method: null },
  attempt: "idle",
  started: null,
  busy: false,
  failed: null,
  draft: "",
  draftInvalid: false,
  onProvider: noop,
  onEmail: noop,
  onDraft: noop,
  onSend: noop,
  onBack: noop,
  onResend: noop,
  onCancel: noop,
  ...over,
});
const html = (over: Partial<SignInPanelProps> = {}) => renderToStaticMarkup(<SignInPanel {...props(over)} />);

describe("sign-in model", () => {
  it("offers every way in until the Worker's discovery says which", () => {
    expect(webProviders({})).toEqual(["apple", "google"]);
    expect(emailOffered({})).toBe(true);
    expect(webProviders({ providers: ["google"] })).toEqual(["google"]);
    expect(emailOffered({ providers: ["apple", "google"] })).toBe(false);
  });

  it("sends a link only to something shaped like an address, trimmed", () => {
    expect(emailToSend("  ada@example.com ")).toBe("ada@example.com");
    expect(emailToSend("")).toBeNull();
    expect(emailToSend("ada")).toBeNull();
    expect(emailToSend("ada@example")).toBeNull();
    expect(emailToSend(`${"a".repeat(250)}@example.com`)).toBeNull();
  });

  it("reads the check screen's line off the newest attempt", () => {
    expect(checkState("pending")).toBe("waiting");
    expect(checkState("idle")).toBe("waiting");
    expect(checkState("expired")).toBe("expired");
    expect(checkState("refused")).toBe("refused");
  });

  it("an invite names who asked, what for, and the invited address", () => {
    expect(startCopy(null).title).toBe("Sign in to Aftermath");
    const invite = startCopy({ team: "Studio", inviter: "Grace", email: "ada@example.com" });
    expect(invite.title).toBe("Join Studio");
    expect(invite.description).toBe("Grace invited you to Studio on Aftermath as ada@example.com. Sign in with that address to accept.");
    expect(startCopy({ team: "Studio", inviter: null, email: null }).description).toBe("You're invited to Studio on Aftermath. Sign in to accept.");
  });
});

describe("SignInPanel", () => {
  it("start: Apple, Google, then email, in sentence case, with the real logos", () => {
    const out = html();
    expect(out).toContain('data-screen="start"');
    expect(out.indexOf("Continue with Apple")).toBeLessThan(out.indexOf("Continue with Google"));
    expect(out.indexOf("Continue with Google")).toBeLessThan(out.indexOf("Continue with email"));
    // Google's G in its brand colours (tokens), never a letter tile.
    expect(out).toContain("fill-brand-google-blue");
    expect(out).toContain("Sign in to Aftermath");
  });

  it("start in a frame that titles it (onboarding) drops its own head; an invite keeps it", () => {
    expect(html({ startHead: false })).not.toContain("Sign in to Aftermath");
    const invited = html({ startHead: false, invite: { team: "Studio", inviter: "Grace", email: "ada@example.com" } });
    expect(invited).toContain('data-invite="true"');
    expect(invited).toContain("Join Studio");
  });

  it("start shows only the ways the Worker offers", () => {
    const out = html({ options: { providers: ["google"] } });
    expect(out).not.toContain("Continue with Apple");
    expect(out).not.toContain("Continue with email");
    expect(out).toContain("Continue with Google");
  });

  it("start while the browser has it: waiting, Cancel, the ways in held", () => {
    const out = html({ attempt: "pending", started: "google" });
    expect(out).toContain('data-testid="onboarding-sign-in-pending"');
    expect(out).toContain('data-testid="onboarding-sign-in-cancel"');
    expect(out).toMatch(/data-testid="sign-in-apple"[^>]*disabled/);
  });

  it("start after an attempt that did not finish says so", () => {
    expect(html({ attempt: "expired" })).toContain("Sign-in didn&#x27;t finish");
  });

  it("email: the address field, Send link, and a way back", () => {
    const out = html({ screen: { kind: "email" }, draft: "ada@", draftInvalid: true });
    expect(out).toContain('data-screen="email"');
    expect(out).toContain('type="email"');
    expect(out).toContain('value="ada@"');
    expect(out).toContain("Enter an email address");
    expect(out).toContain("Send link");
    expect(out).toContain("Use another way");
  });

  it("check your email: the address, waiting, Send again, a different email", () => {
    const out = html({ screen: { kind: "check", email: "ada@example.com" }, attempt: "pending", started: "email" });
    expect(out).toContain('data-screen="check"');
    expect(out).toContain("Check your email");
    expect(out).toContain("ada@example.com");
    expect(out).toContain('data-testid="sign-in-check-waiting"');
    expect(out).toContain("Send again");
    expect(out).toContain("Use a different email");
  });

  it("check your email after the link expired asks for a new one", () => {
    const out = html({ screen: { kind: "check", email: "ada@example.com" }, attempt: "expired" });
    expect(out).toContain('data-testid="sign-in-check-expired"');
  });

  it("signed in: who, whatever screen it was on", () => {
    const out = html({ screen: { kind: "check", email: "ada@example.com" }, state: { signedIn: true, name: "Ada", email: "ada@example.com", method: "account" } });
    expect(out).toContain('data-screen="signed-in"');
    expect(out).toContain("Ada · ada@example.com");
  });
});
