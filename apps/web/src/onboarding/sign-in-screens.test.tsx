import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";
import { checkState, emailOffered, emailToSend, inviteLine, nextLinkIn, resendLabel, type SignInInvite, startCopy, webProviders } from "./sign-in-model";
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
  resendIn: 0,
  onProvider: noop,
  onDraft: noop,
  onSend: noop,
  onBack: noop,
  onResend: noop,
  onCancel: noop,
  ...over,
});
const html = (over: Partial<SignInPanelProps> = {}) => renderToStaticMarkup(<SignInPanel {...props(over)} />);
const INVITE: SignInInvite = { team: "Acme", inviter: "Ayşe", email: "kerem@acme.dev", domain: "acme.dev", detail: "2 shared boards · 5 members", members: ["Ayşe", "Mert", "Kerem", "Lale"] };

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

  it("counts the resend down in m:ss, then offers it", () => {
    expect(resendLabel(42)).toBe("Resend in 0:42");
    expect(resendLabel(60)).toBe("Resend in 1:00");
    expect(resendLabel(0.2)).toBe("Resend in 0:01");
    expect(resendLabel(0)).toBe("Resend link");
  });

  it("never offers a link the Worker would refuse: three per address per 10 minutes", () => {
    const min = 60_000;
    expect(nextLinkIn([], 0)).toBe(0);
    expect(nextLinkIn([0], 30_000)).toBe(30);
    expect(nextLinkIn([0, 1 * min], 2 * min)).toBe(0);
    // Third link at 2 min: the fourth waits until the first is 10 minutes old, not 60 s.
    expect(nextLinkIn([0, 1 * min, 2 * min], 3 * min)).toBe(7 * 60);
    expect(nextLinkIn([0, 1 * min, 2 * min], 10 * min)).toBe(0);
  });

  it("an invite asks to sign in to join, with the invited address or the domain", () => {
    expect(startCopy(null).title).toBe("Welcome to Aftermath");
    expect(startCopy(INVITE)).toEqual({ title: "Sign in to join", description: "Use the address the invite went to, kerem@acme.dev, or any @acme.dev address" });
    expect(startCopy({ ...INVITE, domain: null }).description).toBe("Use the address the invite went to, kerem@acme.dev");
    expect(startCopy({ ...INVITE, email: null }).description).toBe("Use any @acme.dev address");
    expect(inviteLine(INVITE)).toBe("Ayşe invited you to Acme");
    expect(inviteLine({ ...INVITE, inviter: null })).toBe("You're invited to Acme");
  });
});

describe("SignInPanel", () => {
  it("start: the mark, Apple, Google, or, the address and Continue with email, then the skip note", () => {
    const out = html({ onSkip: noop });
    expect(out).toContain('data-screen="start"');
    expect(out).toContain("Welcome to Aftermath");
    const order = ["Continue with Apple", "Continue with Google", ">or<", 'data-testid="sign-in-email-input"', "Continue with email", "Skip for now", "work without an account"];
    for (let i = 1; i < order.length; i++) expect(out.indexOf(order[i - 1]!), order[i]).toBeLessThan(out.indexOf(order[i]!));
    // Google's G in its brand colours (tokens), never a letter tile.
    expect(out).toContain("fill-brand-google-blue");
  });

  it("start inside a frame with its own Skip (onboarding) keeps only the note", () => {
    const out = html();
    expect(out).not.toContain('data-testid="sign-in-skip"');
    expect(out).toContain('data-testid="sign-in-skip-note"');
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

  it("start says when an attempt did not finish, and when an address is not one", () => {
    expect(html({ attempt: "expired" })).toContain("Sign-in didn&#x27;t finish");
    const out = html({ draft: "ada@", draftInvalid: true });
    expect(out).toContain('value="ada@"');
    expect(out).toContain('data-testid="sign-in-email-invalid"');
  });

  it("invite: the invite on top, sign in to join, the invited address, Not you?", () => {
    const out = html({ invite: INVITE, draft: "kerem@acme.dev", onSkip: noop });
    expect(out).toContain('data-invite="true"');
    expect(out).toContain("Ayşe invited you to Acme");
    expect(out).toContain("2 shared boards · 5 members");
    expect(out).toContain("Sign in to join");
    expect(out).toContain('value="kerem@acme.dev"');
    expect(out).toContain('data-testid="sign-in-other-account"');
    expect(out).not.toContain("Welcome to Aftermath");
    expect(out.indexOf('data-testid="sign-in-invite"')).toBeLessThan(out.indexOf("Sign in to join"));
  });

  it("check your email: the address, waiting, Open Mail, the resend countdown, a different email", () => {
    const out = html({ screen: { kind: "check", email: "ada@example.com" }, attempt: "pending", started: "email", resendIn: 42, onOpenMail: noop });
    expect(out).toContain('data-screen="check"');
    expect(out).toContain("Check your email");
    expect(out).toContain("ada@example.com");
    expect(out).toContain('data-testid="sign-in-check-waiting"');
    expect(out).toContain("Open Mail");
    expect(out).toMatch(/data-testid="sign-in-resend"[^>]*disabled[^>]*>Resend in 0:42/);
    expect(out).toContain("Use a different email");
  });

  it("check your email without a mail app, after the link expired: no Open Mail, resend open", () => {
    const out = html({ screen: { kind: "check", email: "ada@example.com" }, attempt: "expired" });
    expect(out).not.toContain("Open Mail");
    expect(out).toContain('data-testid="sign-in-check-expired"');
    expect(out).toMatch(/data-testid="sign-in-resend"(?![^>]*disabled)[^>]*>Resend link/);
  });

  it("signed in: who, whatever screen it was on", () => {
    const out = html({ screen: { kind: "check", email: "ada@example.com" }, state: { signedIn: true, name: "Ada", email: "ada@example.com", method: "account" } });
    expect(out).toContain('data-screen="signed-in"');
    expect(out).toContain("Ada · ada@example.com");
  });
});
