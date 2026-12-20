'use client';

import { useEffect, useRef } from 'react';
import { createMicrophoneAnalyser } from './microphone-analyser';
import { appendFrame, drawMeter, smoothLevel, type MeterFrame } from './microphone-visualizer';

type Props = {
  stream: MediaStream | null;
  onUnavailable: () => void;
};

export default function MicrophoneMeter({ stream, onUnavailable }: Props) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const callbacksRef = useRef({ onUnavailable });
  callbacksRef.current = { onUnavailable };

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

    const draw = () => {
      if (disposed) return;
      const bounds = canvas.getBoundingClientRect();
      const reading = analyser.read();
      appendFrame(history, reading.samples);
      level = smoothLevel(level, reading.level);
      canvas.dataset.level = reading.level.toFixed(4);
      canvas.dataset.glow = level.toFixed(4);
      canvas.setAttribute('aria-valuenow', String(Math.round(reading.level * 100)));
      canvas.dataset.active = 'true';
      drawMeter(context, bounds.width, bounds.height, reducedMotion ? history.slice(-1) : history, level, 1);
      canvas.dataset.trail = String(history.slice(-4, -1).filter((frame) => frame.level > 0).length);
      frameId = requestAnimationFrame(draw);
    };
    frameId = requestAnimationFrame(draw);

    return () => {
      if (disposed) return;
      disposed = true;
      cancelAnimationFrame(frameId);
      observer.disconnect();
      analyser.dispose();
      history.length = 0;
      canvas.dataset.active = 'false';
      canvas.dataset.level = '0.0000';
      canvas.dataset.glow = '0.0000';
      canvas.dataset.trail = '0';
      canvas.setAttribute('aria-valuenow', '0');
      context.clearRect(0, 0, canvas.width, canvas.height);
    };
  }, [stream]);

  return <div className="microphone-meter" aria-hidden={!stream}>
    <canvas ref={canvasRef} role="meter" aria-label="Уровень микрофона" aria-valuemin={0} aria-valuemax={100}
      aria-valuenow={0} data-active="false" data-level="0.0000" data-glow="0.0000" data-trail="0" />
  </div>;
}
