export const GEMINI_TTS_MODEL_ID = "gemini-3.1-flash-tts-preview";
export const GEMINI_TTS_ENDPOINT = "https://generativelanguage.googleapis.com/v1beta/interactions";

export const GEMINI_PREBUILT_VOICES = [
  "Kore", "Aoede", "Puck", "Charon", "Leda", "Zephyr", "Fenrir", "Orus",
  "Achernar", "Achird", "Algenib", "Algieba", "Alnilam", "Autonoe", "Callirrhoe",
  "Despina", "Enceladus", "Erinome", "Gacrux", "Iapetus", "Laomedeia",
  "Rasalgethi", "Sadachbia", "Sadaltager", "Schedar", "Sulafat", "Umbriel",
  "Vindemiatrix", "Zubenelgenubi",
] as const;

export function getGeminiVoiceName(speakerId: number): string {
  const index = Math.abs(Math.trunc(speakerId) - 3) % GEMINI_PREBUILT_VOICES.length;
  return GEMINI_PREBUILT_VOICES[index];
}

export interface GeminiTtsPart {
  text: string;
  speakerId: number;
  style?: string;
}

export interface GeminiTtsVoice {
  speakerId: number;
  voice: string;
}

export interface GeminiTtsRequest {
  model: string;
  input: string;
  response_format: { type: "audio" };
  generation_config: {
    speech_config: Array<{ speaker?: string; voice: string }>;
  };
}

/** Keep requests small enough for stable long-form playback while using the low-latency 3.1 TTS model. */
export function groupGeminiTtsParts(parts: GeminiTtsPart[], maxCharacters = 1400): GeminiTtsPart[][] {
  const groups: GeminiTtsPart[][] = [];
  const limit = Math.max(1, Math.floor(maxCharacters));
  let current: GeminiTtsPart[] = [];
  let speakers = new Set<number>();
  let characters = 0;
  const flush = () => {
    if (current.length) groups.push(current);
    current = [];
    speakers = new Set<number>();
    characters = 0;
  };
  for (const part of parts) {
    const text = part.text.trim();
    if (!text) continue;
    const codePoints = Array.from(text);
    for (let offset = 0; offset < codePoints.length; offset += limit) {
      const chunk = codePoints.slice(offset, offset + limit).join("");
      const addsSpeaker = !speakers.has(part.speakerId);
      if (current.length && ((addsSpeaker && speakers.size >= 2) || characters + chunk.length > limit)) flush();
      current.push({ ...part, text: chunk });
      speakers.add(part.speakerId);
      characters += chunk.length;
    }
  }
  flush();
  return groups;
}

export function buildGeminiTtsRequest(
  parts: GeminiTtsPart[],
  voices: GeminiTtsVoice[],
): GeminiTtsRequest {
  const cleanParts = parts.filter((part) => typeof part.text === "string" && part.text.trim());
  if (!cleanParts.length) throw new Error("没有可合成的朗读文本。");
  const voiceMap = new Map<number, string>(voices.map((entry) => [entry.speakerId, entry.voice] as const));
  const speakerIds = [...new Set(cleanParts.map((part) => part.speakerId))];
  if (speakerIds.length > 2) throw new Error("Gemini 单次最多配置两位角色，请先拆分语音片段。");
  const speakerNames = new Map<number, string>(speakerIds.map((id, index) => [id, "Speaker" + (index + 1)] as const));
  const configuredVoices = speakerIds.map((speakerId) => {
    const voice = voiceMap.get(speakerId);
    if (!voice) throw new Error("缺少角色音色配置。");
    return speakerIds.length > 1
      ? { speaker: speakerNames.get(speakerId) as string, voice }
      : { voice };
  });
  const input = speakerIds.length > 1
    ? "TTS the following Mandarin Chinese audiobook passage. Use the configured voice for each speaker label, keep the voices distinct, and read the lines in order without speaking the labels. Narration should be clear and natural; dialogue should be expressive.\\n\\n"
      + cleanParts.map((part) => `${speakerNames.get(part.speakerId)}: ${part.text.trim()}`).join("\\n")
    : cleanParts.map((part) => part.text.trim()).join("");
  return {
    model: GEMINI_TTS_MODEL_ID,
    input,
    response_format: { type: "audio" },
    generation_config: { speech_config: configuredVoices },
  };
}

export function extractGeminiTtsAudio(payload: unknown): string | null {
  if (!payload || typeof payload !== "object") return null;
  const record = payload as Record<string, unknown>;
  const outputAudio = record.output_audio;
  if (outputAudio && typeof outputAudio === "object") {
    const data = (outputAudio as Record<string, unknown>).data;
    if (typeof data === "string" && data.length > 0) return data;
  }
  if (!Array.isArray(record.steps)) return null;
  for (let stepIndex = record.steps.length - 1; stepIndex >= 0; stepIndex -= 1) {
    const step = record.steps[stepIndex];
    if (!step || typeof step !== "object") continue;
    const content = (step as Record<string, unknown>).content;
    if (!Array.isArray(content)) continue;
    for (let partIndex = content.length - 1; partIndex >= 0; partIndex -= 1) {
      const part = content[partIndex];
      if (!part || typeof part !== "object") continue;
      const item = part as Record<string, unknown>;
      const data = item.data ?? (item.inlineData && typeof item.inlineData === "object"
        ? (item.inlineData as Record<string, unknown>).data
        : undefined);
      if (item.type === "audio" && typeof data === "string" && data.length > 0) return data;
    }
  }
  return null;
}

export function formatGeminiTtsHttpError(status: number, message = ""): Error {
  if (status === 429) {
    return new Error("Gemini 免费额度已用尽或触发限流（429）。已停止本章后续语音请求，不会自动切换付费接口。");
  }
  if (status === 401 || status === 403) {
    return new Error("Gemini API Key 无效，或当前密钥没有语音生成权限。请检查听书设置。");
  }
  if (status === 400) {
    return new Error("Gemini 拒绝了本次语音请求：" + (message || "请求参数不受支持。"));
  }
  return new Error("Gemini 在线语音请求失败（HTTP " + status + "）：" + (message || "请稍后重试。"));
}
