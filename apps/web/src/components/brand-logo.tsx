import { useId, useState } from "react";
import { AftermathMark } from "@/chat/aftermath-mark";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import { type BrandLogoId, pluginLogoFor } from "./brand-logo-map";

/*
 * The app's one logo set (UI v2: real app logos): every agent, AI provider,
 * tracker, sign-in service and plugin mark is drawn here, and nowhere else. Mono marks (OpenAI,
 * GitHub, Sentry, Apple, Aftermath) take the text colour around them; colour marks keep their
 * brand colours, from `--brand-*` tokens (styles.css) so no hex sits in a component. Paths:
 * Simple Icons (CC0) and the design's own `ui.css`. Google's agents (Gemini CLI, Antigravity) both wear
 * the Google AI mark, as the design draws them (SettingsModal.dc.html, design sync 2026-12-14).
 * Decorative: the control that holds a logo names it.
 */

const CLAUDE =
  "m4.7144 15.9555 4.7174-2.6471.079-.2307-.079-.1275h-.2307l-.7893-.0486-2.6956-.0729-2.3375-.0971-2.2646-.1214-.5707-.1215-.5343-.7042.0546-.3522.4797-.3218.686.0608 1.5179.1032 2.2767.1578 1.6514.0972 2.4468.255h.3886l.0546-.1579-.1336-.0971-.1032-.0972L6.973 9.8356l-2.55-1.6879-1.3356-.9714-.7225-.4918-.3643-.4614-.1578-1.0078.6557-.7225.8803.0607.2246.0607.8925.686 1.9064 1.4754 2.4893 1.8336.3643.3035.1457-.1032.0182-.0728-.164-.2733-1.3539-2.4467-1.445-2.4893-.6435-1.032-.17-.6194c-.0607-.255-.1032-.4674-.1032-.7285L6.287.1335 6.6997 0l.9957.1336.419.3642.6192 1.4147 1.0018 2.2282 1.5543 3.0296.4553.8985.2429.8318.091.255h.1579v-.1457l.1275-1.706.2368-2.0947.2307-2.6957.0789-.7589.3764-.9107.7468-.4918.5828.2793.4797.686-.0668.4433-.2853 1.8517-.5586 2.9021-.3643 1.9429h.2125l.2429-.2429.9835-1.3053 1.6514-2.0643.7286-.8196.85-.9046.5464-.4311h1.0321l.759 1.1293-.34 1.1657-1.0625 1.3478-.8804 1.1414-1.2628 1.7-.7893 1.36.0729.1093.1882-.0183 2.8535-.607 1.5421-.2794 1.8396-.3157.8318.3886.091.3946-.3278.8075-1.967.4857-2.3072.4614-3.4364.8136-.0425.0304.0486.0607 1.5482.1457.6618.0364h1.621l3.0175.2247.7892.522.4736.6376-.079.4857-1.2142.6193-1.6393-.3886-3.825-.9107-1.3113-.3279h-.1822v.1093l1.0929 1.0686 2.0035 1.8092 2.5075 2.3314.1275.5768-.3218.4554-.34-.0486-2.2039-1.6575-.85-.7468-1.9246-1.621h-.1275v.17l.4432.6496 2.3436 3.5214.1214 1.0807-.17.3521-.6071.2125-.6679-.1214-1.3721-1.9246L14.38 17.959l-1.1414-1.9428-.1397.079-.674 7.2552-.3156.3703-.7286.2793-.6071-.4614-.3218-.7468.3218-1.4753.3886-1.9246.3157-1.53.2853-1.9004.17-.6314-.0121-.0425-.1397.0182-1.4328 1.9672-2.1796 2.9446-1.7243 1.8456-.4128.164-.7164-.3704.0667-.6618.4008-.5889 2.386-3.0357 1.4389-1.882.929-1.0868-.0062-.1579h-.0546l-6.3385 4.1164-1.1293.1457-.4857-.4554.0608-.7467.2307-.2429 1.9064-1.3114Z";
const OPENAI =
  "M22.2819 9.8211a5.9847 5.9847 0 0 0-.5157-4.9108 6.0462 6.0462 0 0 0-6.5098-2.9A6.0651 6.0651 0 0 0 4.9807 4.1818a5.9847 5.9847 0 0 0-3.9977 2.9 6.0462 6.0462 0 0 0 .7427 7.0966 5.98 5.98 0 0 0 .511 4.9107 6.051 6.051 0 0 0 6.5146 2.9001A5.9847 5.9847 0 0 0 13.2599 24a6.0557 6.0557 0 0 0 5.7718-4.2058 5.9894 5.9894 0 0 0 3.9977-2.9001 6.0557 6.0557 0 0 0-.7475-7.0729zm-9.022 12.6081a4.4755 4.4755 0 0 1-2.8764-1.0408l.1419-.0804 4.7783-2.7582a.7948.7948 0 0 0 .3927-.6813v-6.7369l2.02 1.1686a.071.071 0 0 1 .038.052v5.5826a4.504 4.504 0 0 1-4.4945 4.4944zm-9.6607-4.1254a4.4708 4.4708 0 0 1-.5346-3.0137l.142.0852 4.783 2.7582a.7712.7712 0 0 0 .7806 0l5.8428-3.3685v2.3324a.0804.0804 0 0 1-.0332.0615L9.74 19.9502a4.4992 4.4992 0 0 1-6.1408-1.6464zM2.3408 7.8956a4.485 4.485 0 0 1 2.3655-1.9728V11.6a.7664.7664 0 0 0 .3879.6765l5.8144 3.3543-2.0201 1.1685a.0757.0757 0 0 1-.071 0l-4.8303-2.7865A4.504 4.504 0 0 1 2.3408 7.872zm16.5963 3.8558L13.1038 8.364 15.1192 7.2a.0757.0757 0 0 1 .071 0l4.8303 2.7913a4.4944 4.4944 0 0 1-.6765 8.1042v-5.6772a.79.79 0 0 0-.407-.667zm2.0107-3.0231l-.142-.0852-4.7735-2.7818a.7759.7759 0 0 0-.7854 0L9.409 9.2297V6.8974a.0662.0662 0 0 1 .0284-.0615l4.8303-2.7866a4.4992 4.4992 0 0 1 6.6802 4.66zM8.3065 12.863l-2.02-1.1638a.0804.0804 0 0 1-.038-.0567V6.0742a4.4992 4.4992 0 0 1 7.3757-3.4537l-.142.0805L8.704 5.459a.7948.7948 0 0 0-.3927.6813zm1.0976-2.3654l2.602-1.4998 2.6069 1.4998v2.9994l-2.5974 1.4997-2.6067-1.4997Z";
/** The Google AI mark as the design draws it (ui.css `.logo-gemini`): Gemini CLI and Antigravity. */
const GEMINI = "M12 24A14.304 14.304 0 0 0 0 12 14.304 14.304 0 0 0 12 0a14.305 14.305 0 0 0 12 12 14.305 14.305 0 0 0-12 12";
/** Meta's mark (Simple Icons, CC0): the Muse agent wears its maker's logo, as Codex wears OpenAI's. */
const META =
  "M6.915 4.03c-1.968 0-3.683 1.28-4.871 3.113C.704 9.208 0 11.883 0 14.449c0 .706.07 1.369.21 1.973a6.624 6.624 0 0 0 .265.86 5.297 5.297 0 0 0 .371.761c.696 1.159 1.818 1.927 3.593 1.927 1.497 0 2.633-.671 3.965-2.444.76-1.012 1.144-1.626 2.663-4.32l.756-1.339.186-.325c.061.1.121.196.183.3l2.152 3.595c.724 1.21 1.665 2.556 2.47 3.314 1.046.987 1.992 1.22 3.06 1.22 1.075 0 1.876-.355 2.455-.843a3.743 3.743 0 0 0 .81-.973c.542-.939.861-2.127.861-3.745 0-2.72-.681-5.357-2.084-7.45-1.282-1.912-2.957-2.93-4.716-2.93-1.047 0-2.088.467-3.053 1.308-.652.57-1.257 1.29-1.82 2.05-.69-.875-1.335-1.547-1.958-2.056-1.182-.966-2.315-1.303-3.454-1.303zm10.16 2.053c1.147 0 2.188.758 2.992 1.999 1.132 1.748 1.647 4.195 1.647 6.4 0 1.548-.368 2.9-1.839 2.9-.58 0-1.027-.23-1.664-1.004-.496-.601-1.343-1.878-2.832-4.358l-.617-1.028a44.908 44.908 0 0 0-1.255-1.98c.07-.109.141-.224.211-.327 1.12-1.667 2.118-2.602 3.358-2.602zm-10.201.553c1.265 0 2.058.791 2.675 1.446.307.327.737.871 1.234 1.579l-1.02 1.566c-.757 1.163-1.882 3.017-2.837 4.338-1.191 1.649-1.81 1.817-2.486 1.817-.524 0-1.038-.237-1.383-.794-.263-.426-.464-1.13-.464-2.046 0-2.221.63-4.535 1.66-6.088.454-.687.964-1.226 1.533-1.533a2.264 2.264 0 0 1 1.088-.285z";
/* The further agents' marks (lobe-icons, MIT), mono: they take the text colour around them. */
const OPENCODE =
  "M16 6H8v12h8V6zm4 16H4V2h16v20z";
const COPILOT =
  "M19.245 5.364c1.322 1.36 1.877 3.216 2.11 5.817.622 0 1.2.135 1.592.654l.73.964c.21.278.323.61.323.955v2.62c0 .339-.173.669-.453.868C20.239 19.602 16.157 21.5 12 21.5c-4.6 0-9.205-2.583-11.547-4.258-.28-.2-.452-.53-.453-.868v-2.62c0-.345.113-.679.321-.956l.73-.963c.392-.517.974-.654 1.593-.654l.029-.297c.25-2.446.81-4.213 2.082-5.52 2.461-2.54 5.71-2.851 7.146-2.864h.198c1.436.013 4.685.323 7.146 2.864zm-7.244 4.328c-.284 0-.613.016-.962.05-.123.447-.305.85-.57 1.108-1.05 1.023-2.316 1.18-2.994 1.18-.638 0-1.306-.13-1.851-.464-.516.165-1.012.403-1.044.996a65.882 65.882 0 00-.063 2.884l-.002.48c-.002.563-.005 1.126-.013 1.69.002.326.204.63.51.765 2.482 1.102 4.83 1.657 6.99 1.657 2.156 0 4.504-.555 6.985-1.657a.854.854 0 00.51-.766c.03-1.682.006-3.372-.076-5.053-.031-.596-.528-.83-1.046-.996-.546.333-1.212.464-1.85.464-.677 0-1.942-.157-2.993-1.18-.266-.258-.447-.661-.57-1.108-.32-.032-.64-.049-.96-.05zm-2.525 4.013c.539 0 .976.426.976.95v1.753c0 .525-.437.95-.976.95a.964.964 0 01-.976-.95v-1.752c0-.525.437-.951.976-.951zm5 0c.539 0 .976.426.976.95v1.753c0 .525-.437.95-.976.95a.964.964 0 01-.976-.95v-1.752c0-.525.437-.951.976-.951zM7.635 5.087c-1.05.102-1.935.438-2.385.906-.975 1.037-.765 3.668-.21 4.224.405.394 1.17.657 1.995.657h.09c.649-.013 1.785-.176 2.73-1.11.435-.41.705-1.433.675-2.47-.03-.834-.27-1.52-.63-1.813-.39-.336-1.275-.482-2.265-.394zm6.465.394c-.36.292-.6.98-.63 1.813-.03 1.037.24 2.06.675 2.47.968.957 2.136 1.104 2.776 1.11h.044c.825 0 1.59-.263 1.995-.657.555-.556.765-3.187-.21-4.224-.45-.468-1.335-.804-2.385-.906-.99-.088-1.875.058-2.265.394zM12 7.615c-.24 0-.525.015-.84.044.03.16.045.336.06.526l-.001.159a2.94 2.94 0 01-.014.25c.225-.022.425-.027.612-.028h.366c.187 0 .387.006.612.028-.015-.146-.015-.277-.015-.409.015-.19.03-.365.06-.526a9.29 9.29 0 00-.84-.044z";
const CURSOR =
  "M22.106 5.68L12.5.135a.998.998 0 00-.998 0L1.893 5.68a.84.84 0 00-.419.726v11.186c0 .3.16.577.42.727l9.607 5.547a.999.999 0 00.998 0l9.608-5.547a.84.84 0 00.42-.727V6.407a.84.84 0 00-.42-.726zm-.603 1.176L12.228 22.92c-.063.108-.228.064-.228-.061V12.34a.59.59 0 00-.295-.51l-9.11-5.26c-.107-.062-.063-.228.062-.228h18.55c.264 0 .428.286.296.514z";
const GROK =
  "M9.27 15.29l7.978-5.897c.391-.29.95-.177 1.137.272.98 2.369.542 5.215-1.41 7.169-1.951 1.954-4.667 2.382-7.149 1.406l-2.711 1.257c3.889 2.661 8.611 2.003 11.562-.953 2.341-2.344 3.066-5.539 2.388-8.42l.006.007c-.983-4.232.242-5.924 2.75-9.383.06-.082.12-.164.179-.248l-3.301 3.305v-.01L9.267 15.292M7.623 16.723c-2.792-2.67-2.31-6.801.071-9.184 1.761-1.763 4.647-2.483 7.166-1.425l2.705-1.25a7.808 7.808 0 00-1.829-1A8.975 8.975 0 005.984 5.83c-2.533 2.536-3.33 6.436-1.962 9.764 1.022 2.487-.653 4.246-2.34 6.022-.599.63-1.199 1.259-1.682 1.925l7.62-6.815";
const KIRO =
  "M4.594 6.677C6.67-2.226 18.746-2.211 21.16 6.632c.353 1.297 1.725 7.582-1.673 13.747-1.545 2.797-5.841 5.49-6.99 1.883C8.6 25.477 3.315 24.1 5.789 18.609l-.318.143c-3.57 1.305-3.863-1.208-3.173-2.513.45-.84.727-1.335.937-1.897.353-.975.458-1.568.593-2.498.27-1.837.277-3.607.765-5.167zm8.37.01a.92.92 0 00-.81.428c-.217.323-.33.825-.33 1.462 0 .705.15 1.89 1.14 1.89h.008c.757 0 1.214-.705 1.214-1.89 0-.622-.127-1.125-.367-1.455a1.014 1.014 0 00-.855-.435zm4.08 0a.92.92 0 00-.81.428c-.217.323-.33.825-.33 1.462 0 .705.15 1.89 1.14 1.89h.008c.757 0 1.215-.705 1.215-1.89 0-.622-.128-1.125-.368-1.455a1.014 1.014 0 00-.855-.435z";
const PI =
  "M1 1h16.5v11H12v5.5H6.5V23H1V1zm5.5 5.5V12H12V6.5H6.5z M17.5 12H23v11h-5.5V12z";
const JIRA =
  "M11.571 11.513H0a5.218 5.218 0 0 0 5.232 5.215h2.13v2.057A5.215 5.215 0 0 0 12.575 24V12.518a1.005 1.005 0 0 0-1.005-1.005zm5.723-5.756H5.736a5.215 5.215 0 0 0 5.215 5.214h2.129v2.058a5.218 5.218 0 0 0 5.215 5.214V6.758a1.001 1.001 0 0 0-1.001-1.001zM23.013 0H11.455a5.215 5.215 0 0 0 5.215 5.215h2.129v2.057A5.215 5.215 0 0 0 24 12.483V1.005A1.001 1.001 0 0 0 23.013 0Z";
const LINEAR =
  "M2.886 4.18A11.982 11.982 0 0 1 11.99 0C18.624 0 24 5.376 24 12.009c0 3.64-1.62 6.903-4.18 9.105L2.887 4.18ZM1.817 5.626l16.556 16.556c-.524.33-1.075.62-1.65.866L.951 7.277c.247-.575.537-1.126.866-1.65ZM.322 9.163l14.515 14.515c-.71.172-1.443.282-2.195.322L0 11.358a12 12 0 0 1 .322-2.195Zm-.17 4.862 9.823 9.824a12.02 12.02 0 0 1-9.824-9.824Z";
const GITHUB =
  "M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12";
const SENTRY =
  "M13.91 2.505c-.873-1.448-2.972-1.448-3.844 0L6.904 7.92a15.478 15.478 0 0 1 8.53 12.811h-2.221A13.301 13.301 0 0 0 5.784 9.814l-2.926 5.06a7.65 7.65 0 0 1 4.435 5.848H2.194a.365.365 0 0 1-.298-.534l1.413-2.402a5.16 5.16 0 0 0-1.614-.913L.296 19.275a2.182 2.182 0 0 0 .812 2.999 2.24 2.24 0 0 0 1.086.288h6.983a9.322 9.322 0 0 0-3.845-8.318l1.11-1.922a11.47 11.47 0 0 1 4.95 10.24h5.915a17.242 17.242 0 0 0-7.885-15.28l2.244-3.845a.37.37 0 0 1 .504-.13c.255.14 9.75 16.708 9.928 16.9a.365.365 0 0 1-.327.543h-2.287c.029.612.029 1.223 0 1.831h2.297a2.206 2.206 0 0 0 1.922-3.31z";

const MORE_AGENT_MARKS = { opencode: OPENCODE, copilot: COPILOT, cursor: CURSOR, grok: GROK, kiro: KIRO, pi: PI } as const;

/** The four Slack pieces, each two sub-paths, in their brand colours (Simple Icons, CC0). */
const SLACK: ReadonlyArray<readonly [string, string]> = [
  [
    "fill-brand-slack-red",
    "M5.042 15.165a2.528 2.528 0 0 1-2.52 2.523A2.528 2.528 0 0 1 0 15.165a2.527 2.527 0 0 1 2.522-2.52h2.52v2.52zM6.313 15.165a2.527 2.527 0 0 1 2.521-2.52 2.527 2.527 0 0 1 2.521 2.52v6.313A2.528 2.528 0 0 1 8.834 24a2.528 2.528 0 0 1-2.521-2.522v-6.313z",
  ],
  [
    "fill-brand-slack-blue",
    "M8.834 5.042a2.528 2.528 0 0 1-2.521-2.52A2.528 2.528 0 0 1 8.834 0a2.528 2.528 0 0 1 2.521 2.522v2.52H8.834zM8.834 6.313a2.528 2.528 0 0 1 2.521 2.521 2.528 2.528 0 0 1-2.521 2.521H2.522A2.528 2.528 0 0 1 0 8.834a2.528 2.528 0 0 1 2.522-2.521h6.312z",
  ],
  [
    "fill-brand-slack-green",
    "M18.956 8.834a2.528 2.528 0 0 1 2.522-2.521A2.528 2.528 0 0 1 24 8.834a2.528 2.528 0 0 1-2.522 2.521h-2.522V8.834zM17.688 8.834a2.528 2.528 0 0 1-2.523 2.521 2.527 2.527 0 0 1-2.52-2.521V2.522A2.527 2.527 0 0 1 15.165 0a2.528 2.528 0 0 1 2.523 2.522v6.312z",
  ],
  [
    "fill-brand-slack-yellow",
    "M15.165 18.956a2.528 2.528 0 0 1 2.523 2.522A2.528 2.528 0 0 1 15.165 24a2.527 2.527 0 0 1-2.52-2.522v-2.522h2.52zM15.165 17.688a2.527 2.527 0 0 1-2.52-2.523 2.526 2.526 0 0 1 2.52-2.52h6.313A2.527 2.527 0 0 1 24 15.165a2.528 2.528 0 0 1-2.522 2.523h-6.313z",
  ],
];

/** The logo sizes: the icon scale (`--icon-sm|md|lg`: 14, 16, 20 px), 12 px, or `auto` (the caller sizes it). */
export type BrandLogoSize = "xs" | "sm" | "md" | "lg" | "auto";

const SIZE: Record<Exclude<BrandLogoSize, "auto">, string> = {
  xs: "size-3",
  sm: "size-icon-sm",
  md: "size-icon-md",
  lg: "size-icon-lg",
};

/** A gradient's stops as `--brand-*` tokens (presentation attributes cannot read `var()`; style can). */
function Stops({ tokens }: { readonly tokens: ReadonlyArray<string> }) {
  return tokens.map((t, i) => <stop key={t} offset={tokens.length === 1 ? 0 : i / (tokens.length - 1)} style={{ stopColor: `var(--${t})` }} />);
}

function useGradientId(): string {
  // React's ids carry punctuation (":r1:", "«r1»") that a bare `url(#…)` reference cannot hold.
  return `brand-${useId().replace(/[^\w-]/g, "")}`;
}

function Svg({ id, viewBox = "0 0 24 24", className, children }: { readonly id: BrandLogoId; readonly viewBox?: string; readonly className: string; readonly children: React.ReactNode }) {
  return (
    <svg aria-hidden="true" data-brand-logo={id} viewBox={viewBox} className={className} fill="currentColor">
      {children}
    </svg>
  );
}

/** A gradient mark (the Google AI mark: Gemini, Antigravity): one path filled with brand-token stops. */
function GradientMark({ id, d, tokens, className }: { readonly id: BrandLogoId; readonly d: string; readonly tokens: ReadonlyArray<string>; readonly className: string }) {
  const gid = useGradientId();
  return (
    <Svg id={id} className={className}>
      <defs>
        <linearGradient id={gid} x1="0" y1="24" x2="24" y2="0" gradientUnits="userSpaceOnUse">
          <Stops tokens={tokens} />
        </linearGradient>
      </defs>
      <path fill={`url(#${gid})`} fillRule="evenodd" d={d} />
    </Svg>
  );
}

/**
 * `<BrandLogo id="jira" size="sm" />`: one logo from the shared set, at the icon scale. Use
 * `logoFor` / `pluginLogoFor` (brand-logo-map.ts) to pick the id; `PluginLogo` for a plugin.
 */
export function BrandLogo({ id, size = "md", className }: { readonly id: BrandLogoId; readonly size?: BrandLogoSize; readonly className?: string }) {
  const cls = cn("shrink-0", size === "auto" ? undefined : SIZE[size], className);
  switch (id) {
    case "aftermath":
      return (
        <span data-brand-logo="aftermath" aria-hidden="true" className={cn("inline-flex items-center justify-center", cls)}>
          <AftermathMark className="h-auto w-full" />
        </span>
      );
    case "apple":
      return (
        <span data-brand-logo="apple" aria-hidden="true" className={cn("inline-flex", cls)}>
          <Icon name="apple" size="auto" weight="fill" className="size-full" />
        </span>
      );
    case "claude":
      return (
        <Svg id={id} className={cn("text-brand-claude", cls)}>
          <path d={CLAUDE} />
        </Svg>
      );
    case "gemini":
      return <GradientMark id={id} d={GEMINI} tokens={["brand-gemini-1", "brand-gemini-2", "brand-gemini-3"]} className={cls} />;
    case "antigravity":
      // The Google AI mark, like Gemini's: the design gives Antigravity no mark of its own.
      return <GradientMark id={id} d={GEMINI} tokens={["brand-gemini-1", "brand-gemini-2", "brand-gemini-3"]} className={cls} />;
    case "meta":
      // A mono mark: it takes the text colour around it, as OpenAI's does.
      return (
        <Svg id={id} className={cls}>
          <path d={META} />
        </Svg>
      );
    case "opencode":
    case "copilot":
    case "cursor":
    case "grok":
    case "kiro":
    case "pi":
      return (
        <Svg id={id} className={cls}>
          <path fillRule="evenodd" d={MORE_AGENT_MARKS[id]} />
        </Svg>
      );
    case "jira":
      return (
        <Svg id={id} className={cn("text-brand-jira", cls)}>
          <path d={JIRA} />
        </Svg>
      );
    case "linear":
      return (
        <Svg id={id} className={cn("text-brand-linear", cls)}>
          <path d={LINEAR} />
        </Svg>
      );
    case "google":
      return (
        <Svg id={id} viewBox="0 0 48 48" className={cls}>
          <path className="fill-brand-google-red" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z" />
          <path className="fill-brand-google-blue" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z" />
          <path className="fill-brand-google-yellow" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z" />
          <path className="fill-brand-google-green" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z" />
        </Svg>
      );
    case "chrome":
      // Google Chrome's mark: three segments around the blue centre, in the Google brand tokens.
      return (
        <Svg id={id} viewBox="0 0 48 48" className={cls}>
          <path className="fill-brand-google-green" d="M44 24c0 11.04-8.96 20-20 20S4 35.04 4 24 12.96 4 24 4s20 8.96 20 20z" />
          <path className="fill-brand-google-yellow" d="M24 4v20l8 4-8.84 16H24c11.05 0 20-8.95 20-20S35.05 4 24 4z" />
          <path className="fill-brand-google-red" d="M41.84 15H24v13l-3-1L7.16 13.26C10.68 7.69 16.91 4 24 4c7.8 0 14.55 4.48 17.84 11z" />
          <path className="fill-white" d="M33 24a9 9 0 1 1-18 0 9 9 0 0 1 18 0z" />
          <path className="fill-brand-google-blue" d="M31 24a7 7 0 1 1-14 0 7 7 0 0 1 14 0z" />
        </Svg>
      );
    case "figma":
      return (
        <Svg id={id} viewBox="0 0 16 24" className={cls}>
          <path className="fill-brand-figma-red" d="M4 0h4v8H4a4 4 0 1 1 0-8z" />
          <path className="fill-brand-figma-coral" d="M8 0h4a4 4 0 1 1 0 8H8z" />
          <path className="fill-brand-figma-purple" d="M4 8h4v8H4a4 4 0 1 1 0-8z" />
          <circle className="fill-brand-figma-blue" cx="12" cy="12" r="4" />
          <path className="fill-brand-figma-green" d="M4 16h4v4a4 4 0 1 1-4-4z" />
        </Svg>
      );
    case "slack":
      return (
        <Svg id={id} className={cls}>
          {SLACK.map(([fill, d]) => (
            <path key={fill} className={fill} d={d} />
          ))}
        </Svg>
      );
    case "openai":
      return (
        <Svg id={id} className={cls}>
          <path d={OPENAI} />
        </Svg>
      );
    case "github":
      return (
        <Svg id={id} className={cls}>
          <path d={GITHUB} />
        </Svg>
      );
    case "sentry":
      return (
        <Svg id={id} className={cls}>
          <path d={SENTRY} />
        </Svg>
      );
  }
}

/** Only an inline image is drawn: the server sends a plugin's icon as a `data:image/…` URL. */
const PLUGIN_ICON_RE = /^data:image\/(?:png|jpeg|gif|webp|svg\+xml)[;,]/i;

/**
 * A plugin's mark: its own icon (the `data:image/…` URL its manifest or marketplace entry gives,
 * `PluginItem.icon`), else its brand's logo when it is for one (`pluginLogoFor`), else the neutral
 * fallback, the plugin glyph in the muted text colour, the same everywhere a plugin shows. An icon
 * that fails to load falls back the same way.
 */
export function PluginLogo({
  name,
  icon,
  size = "md",
  className,
}: {
  readonly name: string;
  readonly icon?: string | undefined;
  readonly size?: BrandLogoSize;
  readonly className?: string;
}) {
  const [broken, setBroken] = useState<string | null>(null);
  if (icon !== undefined && broken !== icon && PLUGIN_ICON_RE.test(icon)) {
    return (
      <img
        data-brand-logo="plugin-icon"
        aria-hidden="true"
        alt=""
        src={icon}
        draggable={false}
        onError={() => setBroken(icon)}
        className={cn("shrink-0 object-contain", size === "auto" ? undefined : SIZE[size], className)}
      />
    );
  }
  const id = pluginLogoFor(name);
  if (id !== null) return <BrandLogo id={id} size={size} className={className} />;
  return (
    <span data-brand-logo="plugin" aria-hidden="true" className={cn("inline-flex shrink-0 text-text-muted", size === "auto" ? undefined : SIZE[size], className)}>
      <Icon name="plugins" size="auto" className="size-full" />
    </span>
  );
}
