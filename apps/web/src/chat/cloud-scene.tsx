import type { AgentId } from "@aftermath/contracts";
import type { ReactNode } from "react";
import { agentLogoId } from "@/components/agent-logo";
import { BrandLogo } from "@/components/brand-logo";
import type { BrandLogoId } from "@/components/brand-logo-map";
import { Icon } from "@/components/ui/icon";
import type { CloudLook } from "./cloud-look";

/*
 * The small product window on a cloud machine's card, one for each state. A drawing: it says nothing
 * the card's words do not, and names no step as done that is not known to be. The thread's own title
 * and agent stand in it; its neighbours are made up.
 */

const Logo = ({ id }: { id: BrandLogoId }) => <BrandLogo id={id} size="auto" className="cc-logo" />;

function Window({ title, className = "", children }: { title?: string; className?: string; children: ReactNode }) {
  return (
    <span className={`cc-window ${className}`}>
      <span className="cc-bar">
        <i />
        <i />
        <i />
        {title === undefined ? null : <span>{title}</span>}
      </span>
      {children}
    </span>
  );
}

const Line = ({ logo, text, end, className = "" }: { logo: BrandLogoId; text: string; end?: string; className?: string }) => (
  <span className={`cc-line ${className}`}>
    <Logo id={logo} />
    <span className="cc-text">{text}</span>
    {end === undefined ? null : <em>{end}</em>}
  </span>
);

const Terminal = ({ children }: { children: ReactNode }) => (
  <Window title="Cloud" className="cc-terminal">
    {children}
  </Window>
);

const Step = ({ text }: { text: string }) => (
  <span className="cc-step">
    <b>›</b>
    {text}
  </span>
);

export interface SceneProps {
  readonly look: CloudLook;
  readonly agent: AgentId;
  readonly title: string;
  /** The package's hours left, where there are none. */
  readonly hoursLeft: number;
}

const BARS = [13, 20, 16, 29, 25, 12, 9, 32, 38, 28, 41, 35, 45];

function Drawn({ look, agent, title, hoursLeft }: SceneProps) {
  const own = agentLogoId(agent);
  switch (look) {
    case "waking":
      return (
        <Terminal>
          <Step text="Start the server" />
          <Step text="Attach the disk" />
          <Step text="Start the agents" />
          <span className="cc-step">
            <span className="cc-cursor" />
          </span>
        </Terminal>
      );
    case "wake-failed":
    case "failed":
      return (
        <Terminal>
          <Step text="Start the server" />
          <span className="cc-step cc-step-bad">
            <Icon name="close" size="auto" className="cc-logo" />
            Did not start
          </span>
          <span className="cc-step cc-dim">Stopped</span>
        </Terminal>
      );
    case "setup":
      return (
        <Window title="New machine">
          {(["server", "disk", "agents"] as const).map((part) => (
            <span key={part} className="cc-part">
              {part === "agents" ? (
                <>
                  <Logo id="claude" />
                  <Logo id="openai" />
                  <Logo id="gemini" />
                </>
              ) : (
                <Icon name={part} size="auto" className="cc-logo" />
              )}
              {part === "server" ? "Server" : part === "disk" ? "Storage" : "Agents"}
              <Icon name="spinner" size="auto" className="cc-logo cc-spin" />
            </span>
          ))}
        </Window>
      );
    case "ready":
      return (
        <Window title="Cloud">
          <span className="cc-said cc-text">{title}</span>
          <span className="cc-answer">
            <Logo id={own} />
            On it
          </span>
          <span className="cc-file">
            app.ts <b>+24</b>
            <u>−3</u>
          </span>
        </Window>
      );
    case "asleep":
    case "package":
      return (
        <Window title="Cloud" className="cc-night">
          <Line logo={own} text={title} />
          <Line logo="openai" text="Landing page" />
          <Line logo="gemini" text="Fix sign-in" />
        </Window>
      );
    case "hours":
      return (
        <Window title="This month" className="cc-month">
          <span className="cc-hours">
            <b>{hoursLeft}</b>
            hours left
          </span>
          <span className="cc-bars">
            {BARS.map((height) => (
              <i key={height} style={{ height }} />
            ))}
          </span>
        </Window>
      );
    case "moving":
      return (
        <>
          <Window className="cc-from">
            <Line logo="openai" text="Blog" end="2h" />
            <span className="cc-line" />
            <Line logo="gemini" text="Login" end="1d" />
          </Window>
          <Window className="cc-to">
            <Line logo="claude" text="Tests" />
            <span className="cc-line" />
            <Line logo="openai" text="Docs" />
          </Window>
          <span className="cc-chip">
            <Logo id={own} />
            <span className="cc-text">{title}</span>
          </span>
        </>
      );
    case "back":
      return (
        <>
          <span className="cc-window cc-behind" />
          <Window title="This Mac" className="cc-front">
            <span className="cc-place">
              <Line logo={own} text={title} end="now" className="cc-landing" />
            </span>
            <Line logo="openai" text="Landing page" end="2h" />
            <Line logo="gemini" text="Fix sign-in" end="1d" />
          </Window>
        </>
      );
  }
}

export function CloudScene(props: SceneProps) {
  return (
    <span aria-hidden="true" data-look={props.look} className="cc-scene">
      <Drawn {...props} />
    </span>
  );
}
