/**
 * A microphone's name as people say it: macOS's "MacBook Pro Microphone (Built-in)" is
 * "MacBook Pro", "Default - AirPods Pro (Bluetooth)" is "AirPods Pro".
 */
export const microphoneName = (label: string): string => {
  const short = label
    .replace(/^(default|communications) - /i, "")
    .replace(/\s*\([^()]*\)\s*$/, "")
    .replace(/\s+microphone$/i, "")
    .trim();
  return short === "" ? label : short;
};
