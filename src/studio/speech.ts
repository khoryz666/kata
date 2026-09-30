// Browser speech recognition (Chrome, Edge, Safari). Returns null where the
// Web Speech API is unavailable, and the Studio hides the mic button.

interface RecognitionResultEvent {
  resultIndex: number;
  results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }>;
}

interface Recognition {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  onresult: ((e: RecognitionResultEvent) => void) | null;
  onend: (() => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  start(): void;
  stop(): void;
}

type RecognitionCtor = new () => Recognition;

function ctor(): RecognitionCtor | null {
  const w = window as unknown as { SpeechRecognition?: RecognitionCtor; webkitSpeechRecognition?: RecognitionCtor };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

export const speechSupported = () => ctor() !== null;

export function listen(
  lang: string,
  onText: (text: string, final: boolean) => void,
  onDone: (error?: string) => void,
): () => void {
  const Ctor = ctor();
  if (!Ctor) {
    onDone("unsupported");
    return () => {};
  }
  const rec = new Ctor();
  rec.lang = lang;
  rec.interimResults = true;
  rec.continuous = false;
  let transcript = "";
  rec.onresult = (e) => {
    let interim = "";
    for (let i = e.resultIndex; i < e.results.length; i++) {
      const r = e.results[i];
      if (r.isFinal) transcript += r[0].transcript;
      else interim += r[0].transcript;
    }
    onText((transcript + interim).trim(), interim === "");
  };
  rec.onerror = (e) => onDone(e.error);
  rec.onend = () => onDone();
  rec.start();
  return () => rec.stop();
}
