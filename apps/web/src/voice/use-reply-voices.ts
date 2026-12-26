import { useEffect, useState } from "react";
import { isRemoteWindow } from "@/remote/remote-config";
import { sortVoices } from "./reply-voices";

/** The voices on this Mac, asked each time Settings opens: one downloaded since then shows up. */
export const useReplyVoices = (): readonly SpeechVoice[] => {
  const [voices, setVoices] = useState<readonly SpeechVoice[]>([]);
  useEffect(() => {
    const api = isRemoteWindow() ? undefined : window.aftermathShell?.speechOut;
    if (api?.voices === undefined) return;
    let live = true;
    void api
      .voices()
      .then((list) => {
        if (live) setVoices(sortVoices(list, navigator.languages));
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, []);
  return voices;
};
