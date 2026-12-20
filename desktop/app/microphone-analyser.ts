import { audioLevel } from './microphone-level.ts';

export type MicrophoneAnalyser = {
  read: () => { samples: Float32Array; level: number };
  dispose: () => void;
};

export function createMicrophoneAnalyser(stream: MediaStream, context: AudioContext = new AudioContext()): MicrophoneAnalyser {
  let disposed = false;
  try {
    const source = context.createMediaStreamSource(stream);
    const analyser = context.createAnalyser();
    analyser.fftSize = 2048;
    analyser.smoothingTimeConstant = 0;
    source.connect(analyser);
    const samples = new Float32Array(analyser.fftSize);

    return {
      read: () => {
        if (disposed) return { samples: new Float32Array(0), level: 0 };
        analyser.getFloatTimeDomainData(samples);
        return { samples, level: audioLevel(samples) };
      },
      dispose: () => {
        if (disposed) return;
        disposed = true;
        source.disconnect();
        analyser.disconnect();
        void context.close().catch(() => undefined);
      },
    };
  } catch (error) {
    void context.close().catch(() => undefined);
    throw error;
  }
}
