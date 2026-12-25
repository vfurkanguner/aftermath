/*
 * The Whisper model dictation can run on (Whisper.swift): every file it needs, pinned to a commit
 * and to its SHA-256, so what is loaded is what was tried. Changing a file means a new `MODEL_ID`
 * (its own folder; the old one is left for `remove` to clear).
 *
 * OpenAI's Whisper large-v3-turbo (MIT), converted to Core ML and compressed by Argmax
 * (huggingface.co/argmaxinc/whisperkit-coreml, MIT); the tokenizer is OpenAI's own (Apache 2.0).
 */

export interface ModelFile {
  /** Where it goes, inside the model's folder. */
  readonly path: string;
  readonly url: string;
  readonly size: number;
  readonly sha256: string;
}

export const MODEL_ID = "whisper-large-v3-turbo-1";

const MODEL =
  "https://huggingface.co/argmaxinc/whisperkit-coreml/resolve/0f63a7800b00dd0226abd051b906c246e1907482/openai_whisper-large-v3-v20240930_626MB";
const TOKENIZER = "https://huggingface.co/openai/whisper-large-v3/resolve/06f233fe06e710322aca913c1bc4249a0d71fce1";

const model = (path: string, size: number, sha256: string): ModelFile => ({ path, url: `${MODEL}/${path}`, size, sha256 });
const tokenizer = (name: string, size: number, sha256: string): ModelFile => ({
  path: `tokenizer/${name}`,
  url: `${TOKENIZER}/${name}`,
  size,
  sha256,
});

export const MODEL_FILES: readonly ModelFile[] = [
  model("config.json", 1149, "f01d83dd891791d6f12421c05d3ed8ebbe70866f10d6c9a7a7e80b558ce5a0f1"),
  model("generation_config.json", 2767, "7fbb053a023be11fbeccd8421811610308143daa93d9617c52aab4a0fa1491c6"),
  tokenizer("config.json", 1272, "ad0e8d1e46f4d01f7861a21509e5d0f977d6cc1f367a370603c92541d819807b"),
  tokenizer("tokenizer_config.json", 282843, "844b642c73a91359722f47b35705f7174686df33d252695d8572cf9ac03a6389"),
  tokenizer("tokenizer.json", 2480617, "6d8cbd7cd0d8d5815e478dac67b85a26bbe77c1f5e0c6d76d1ce2abc0e5f21ca"),
  model("MelSpectrogram.mlmodelc/analytics/coremldata.bin", 243, "c5be419f8622083ac7046306400643539f0e7577c843448c36defc090d41e7ce"),
  model("MelSpectrogram.mlmodelc/coremldata.bin", 329, "2bfc12cffc2e45e039c7a18f384f09adffb72c182fcd93f9413d405d1a6c1130"),
  model("MelSpectrogram.mlmodelc/metadata.json", 1850, "2bc552e09a6f124d9e6c178dd1a6979e010206acb26308b2224887c9dcbeb35f"),
  model("MelSpectrogram.mlmodelc/model.mil", 10143, "c270b95b5f81d7f7d0b8a3e8f991d4e5812a37cad29349868a35b91f3a6a4463"),
  model("MelSpectrogram.mlmodelc/weights/weight.bin", 373376, "009d9fb8f6b589accfa08cebf1c712ef07c3405229ce3cfb3a57ee033c9d8a49"),
  model("TextDecoder.mlmodelc/analytics/coremldata.bin", 243, "3913b8c9716b284a917cf3744f4d415f2a05e2b910594a14c6cc10092284d3f8"),
  model("TextDecoder.mlmodelc/coremldata.bin", 633, "3faabaf66930e66956d8291d0ff485fb382496e30a91a7185548b9b898ce90a9"),
  model("TextDecoder.mlmodelc/metadata.json", 4924, "994f6030d7b1a8be999940444c3cf5d6a57d40ddd4423cf1d1fc93520aa1b052"),
  model("TextDecoder.mlmodelc/model.mil", 217177, "dbe833be9e64348c95b7fa598d0ae4309a91aedce4e82fa500a714b0e4b5d754"),
  model("TextDecoder.mlmodelc/weights/weight.bin", 203199860, "d69700903d518ada33170ab77faaaf464496fb9ff65752c6d5a6109aa2fb02db"),
  model("AudioEncoder.mlmodelc/analytics/coremldata.bin", 243, "56793886ab1adb9ca8a4e335efbe8af6640f40d958ab2d29c3ad2d7d6f712e95"),
  model("AudioEncoder.mlmodelc/coremldata.bin", 348, "ffa9eb76e8e9d9be75a4d527e5249e61d67fd43081c5aa110fd24efa6c8c5ea3"),
  model("AudioEncoder.mlmodelc/metadata.json", 1922, "a87a3375afe79e88e27af30247e234e706b98679dedfd1b021a74f7ee108c669"),
  model("AudioEncoder.mlmodelc/model.mil", 934263, "3cec2580fb07b12a88087f0e1586c6ba2982980eb36499561e1ffca2b0950442"),
  model("AudioEncoder.mlmodelc/weights/weight.bin", 421968768, "e4740fa28ed65907af754af893dfce98473fafb84dd8d718ad346985fe7678c1"),
];
