/**
 * Record a voice message in a browser, in a format every Nexus client plays
 * (iPhones can't play the WebM / Ogg that Chrome and Firefox record):
 * Safari's MP4/AAC as it is, anything else decoded and written as 16 kHz mono
 * WAV (speech quality, ~32 KB a second).
 *
 * ```ts
 * const rec = await recordVoice();          // asks for the microphone
 * // … the user taps send
 * const voice = await rec.stop();           // or rec.cancel()
 * if (voice) await chat.sendVoice(threadId, voice.blob, { fileName: voice.fileName });
 * ```
 *
 * React Native has no MediaRecorder: record with your audio library (AAC
 * `.m4a`) and pass the bytes to `chat.sendVoice`.
 */

export interface VoiceRecording {
  blob: Blob;
  fileName: string;
  mimeType: string;
  durationMs: number;
}

export interface VoiceRecorderHandle {
  /** Stop and return the recording (null when it was shorter than `minMs`). */
  stop(): Promise<VoiceRecording | null>;
  /** Stop and throw it away. */
  cancel(): void;
  pause(): void;
  resume(): void;
  /** Milliseconds recorded so far (pauses excluded). */
  readonly elapsedMs: number;
}

/** Start recording from the microphone (browsers). Rejects when the user refuses it. */
export async function recordVoice(opts: { minMs?: number } = {}): Promise<VoiceRecorderHandle> {
  if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
    throw new Error('recordVoice: this environment cannot record audio (browsers only — React Native: use your audio library).');
  }
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
  const mime = ['audio/mp4', 'audio/webm;codecs=opus', 'audio/ogg;codecs=opus'].find((m) => MediaRecorder.isTypeSupported(m));
  const recorder = new MediaRecorder(stream, mime ? { mimeType: mime, audioBitsPerSecond: 32_000 } : undefined);
  const chunks: Blob[] = [];
  recorder.ondataavailable = (e) => e.data.size && chunks.push(e.data);
  let recorded = 0;
  let since = Date.now();
  let paused = false;
  recorder.start(250);
  const release = () => stream.getTracks().forEach((t) => t.stop());
  const elapsed = () => recorded + (paused ? 0 : Date.now() - since);

  return {
    get elapsedMs() {
      return elapsed();
    },
    pause() {
      if (paused) return;
      recorded = elapsed();
      paused = true;
      recorder.pause();
    },
    resume() {
      if (!paused) return;
      paused = false;
      since = Date.now();
      recorder.resume();
    },
    cancel() {
      recorder.onstop = release;
      if (recorder.state !== 'inactive') recorder.stop();
      else release();
    },
    async stop() {
      const durationMs = elapsed();
      await new Promise<void>((done) => {
        recorder.onstop = () => done();
        recorder.stop();
      });
      release();
      if (durationMs < (opts.minMs ?? 600)) return null;
      const type = recorder.mimeType || mime || 'audio/webm';
      const raw = new Blob(chunks, { type });
      if (type.startsWith('audio/mp4')) return { blob: raw, fileName: 'voice.m4a', mimeType: 'audio/mp4', durationMs };
      return { blob: await toWav(raw), fileName: 'voice.wav', mimeType: 'audio/wav', durationMs };
    },
  };
}

async function toWav(blob: Blob): Promise<Blob> {
  const ctx = new AudioContext();
  try {
    const decoded = await ctx.decodeAudioData(await blob.arrayBuffer());
    const rate = 16_000;
    const offline = new OfflineAudioContext(1, Math.ceil(decoded.duration * rate), rate);
    const src = offline.createBufferSource();
    src.buffer = decoded;
    src.connect(offline.destination);
    src.start();
    return new Blob([wav((await offline.startRendering()).getChannelData(0), rate)], { type: 'audio/wav' });
  } finally {
    void ctx.close();
  }
}

/** 16-bit PCM WAV. */
export function wav(samples: Float32Array, rate: number): ArrayBuffer {
  const buf = new ArrayBuffer(44 + samples.length * 2);
  const v = new DataView(buf);
  const str = (o: number, s: string) => {
    for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i));
  };
  str(0, 'RIFF');
  v.setUint32(4, 36 + samples.length * 2, true);
  str(8, 'WAVE');
  str(12, 'fmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, rate, true);
  v.setUint32(28, rate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  str(36, 'data');
  v.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    const x = Math.max(-1, Math.min(1, samples[i] ?? 0));
    v.setInt16(44 + i * 2, x < 0 ? x * 0x8000 : x * 0x7fff, true);
  }
  return buf;
}
