// The dictation microphone's AudioWorklet (`src/voice/recorder.ts`): batches the render quantum's
// 128 frames into ~100 ms posts, off the main thread. In public/ so the build copies it as it is
// (Vite would inline a small module as a data: URL), and the app loads it from its own origin: the
// renderer's CSP (`script-src 'self'`) refuses blob: and data: modules.
//
// Port in: {type:"flush"} — post what is buffered now, then {type:"flushed"}.
// Port out: Float32Array chunks, then {type:"flushed"} after a flush.
class AftermathDictationTap extends AudioWorkletProcessor {
  constructor() {
    super();
    this.size = Math.max(128, Math.round(sampleRate / 10));
    this.buffer = new Float32Array(this.size);
    this.filled = 0;
    this.port.onmessage = (e) => {
      if (e.data?.type !== "flush") return;
      if (this.filled > 0) this.port.postMessage(this.buffer.slice(0, this.filled));
      this.filled = 0;
      this.port.postMessage({ type: "flushed" });
    };
  }

  process(inputs) {
    const channel = inputs[0]?.[0];
    if (channel) {
      let at = 0;
      while (at < channel.length) {
        const take = Math.min(this.size - this.filled, channel.length - at);
        this.buffer.set(channel.subarray(at, at + take), this.filled);
        this.filled += take;
        at += take;
        if (this.filled === this.size) {
          this.port.postMessage(this.buffer.slice(0));
          this.filled = 0;
        }
      }
    }
    return true;
  }
}

registerProcessor("aftermath-dictation-tap", AftermathDictationTap);
