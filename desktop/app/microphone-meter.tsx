'use client';

import { useEffect, useRef } from 'react';
import { createMicrophoneAnalyser } from './microphone-analyser';
import { appendFrame, drawMeter, smoothLevel, type MeterFrame } from './microphone-visualizer';

type Props = {
  stream: MediaStream | null;
  active: boolean;
  onUnavailable: () => void;
  onInterrupted: () => void;
};

export default function MicrophoneMeter({ stream, active, onUnavailable, onInterrupted }: Props) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const activeRef = useRef(active);
  const callbacksRef = useRef({ onUnavailable, onInterrupted });
  activeRef.current = active;
  callbacksRef.current = { onUnavailable, onInterrupted };

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !stream) return;
    const context = canvas.getContext('2d');
    if (!context) {
      callbacksRef.current.onUnavailable();
      return;
    }

    let analyser: ReturnType<typeof createMicrophoneAnalyser>;
    try {
      analyser = createMicrophoneAnalyser(stream);
    } catch {
      callbacksRef.current.onUnavailable();
      return;
    }

    let disposed = false;
    let frameId = 0;
    let level = 0;
    let opacity = 1;
    let previousTime = performance.now();
    const history: MeterFrame[] = [];
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    const resize = () => {
      const bounds = canvas.getBoundingClientRect();
      const ratio = window.devicePixelRatio || 1;
      canvas.width = Math.max(1, Math.round(bounds.width * ratio));
      canvas.height = Math.max(1, Math.round(bounds.height * ratio));
      context.setTransform(ratio, 0, 0, ratio, 0, 0);
    };
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(canvas);

    const interrupted = () => callbacksRef.current.onInterrupted();
    stream.getAudioTracks().forEach((track) => track.addEventListener('ended', interrupted));

    const draw = (time: number) => {
      if (disposed) return;
      const elapsed = Math.min(50, time - previousTime);
      previousTime = time;
      const bounds = canvas.getBoundingClientRect();

      if (activeRef.current) {
        const reading = analyser.read();
        appendFrame(history, reading.samples);
        level = smoothLevel(level, reading.level);
        opacity = 1;
        canvas.dataset.level = reading.level.toFixed(4);
        canvas.dataset.glow = level.toFixed(4);
        canvas.setAttribute('aria-valuenow', String(Math.round(reading.level * 100)));
        canvas.dataset.active = 'true';
      } else {
        opacity = Math.max(0, opacity - elapsed / 220);
        level *= 0.8;
        canvas.dataset.active = opacity > 0 ? 'fading' : 'false';
        canvas.dataset.glow = '0.0000';
      }

      drawMeter(context, bounds.width, bounds.height, reducedMotion ? history.slice(-1) : history, level, opacity);
      canvas.dataset.trail = String(opacity > 0 ? history.slice(-4, -1).filter((frame) => frame.level > 0).length : 0);
      if (activeRef.current || opacity > 0) frameId = requestAnimationFrame(draw);
      else {
        history.length = 0;
        context.clearRect(0, 0, bounds.width, bounds.height);
        canvas.dataset.level = '0.0000';
      }
    };
    frameId = requestAnimationFrame(draw);

    return () => {
      if (disposed) return;
      disposed = true;
      cancelAnimationFrame(frameId);
      observer.disconnect();
      stream.getAudioTracks().forEach((track) => track.removeEventListener('ended', interrupted));
      analyser.dispose();
      history.length = 0;
      canvas.dataset.active = 'false';
      canvas.dataset.level = '0.0000';
      canvas.dataset.glow = '0.0000';
      canvas.dataset.trail = '0';
      context.clearRect(0, 0, canvas.width, canvas.height);
    };
  }, [stream]);

  return <div className="microphone-meter" aria-hidden={!stream}>
    <canvas ref={canvasRef} role="meter" aria-label="Уровень микрофона" aria-valuemin={0} aria-valuemax={100}
      aria-valuenow={0} data-active="false" data-level="0.0000" data-glow="0.0000" data-trail="0" />
  </div>;
}
