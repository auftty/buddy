'use client';

import { useEffect, useRef, useState } from 'react';
import { conversationStarters } from './conversation-starters';
import MicrophoneMeter from './microphone-meter';

type Message = { role: 'user' | 'buddy'; text: string };
type SpeechMode = 'simple' | 'advanced';
type Status = 'ready' | 'recording' | 'waiting';
type FailedTurn = { audio: Blob; history: Message[]; speechMode: SpeechMode; retryable: boolean };

const maxHistoryMessages = 100;
const stopStream = (stream: MediaStream) => stream.getTracks().forEach((track) => track.stop());

export default function Home() {
  const [messages, setMessages] = useState<Message[]>([]);
  const [speechMode, setSpeechMode] = useState<SpeechMode>('simple');
  const [starterIndex, setStarterIndex] = useState(0);
  const [status, setStatus] = useState<Status>('ready');
  const [notice, setNotice] = useState('Перед первой отправкой запись и текст диалога будут переданы в Groq для обработки.');
  const [failedTurn, setFailedTurn] = useState<FailedTurn | null>(null);
  const [copiedMessage, setCopiedMessage] = useState<number | null>(null);
  const [isExporting, setIsExporting] = useState(false);
  const [meterStream, setMeterStream] = useState<MediaStream | null>(null);
  const [microphones, setMicrophones] = useState<MediaDeviceInfo[]>([]);
  const [selectedDeviceId, setSelectedDeviceId] = useState('');
  const [switchingMicrophone, setSwitchingMicrophone] = useState(false);
  const recorder = useRef<MediaRecorder | null>(null);
  const chunks = useRef<Blob[]>([]);
  const spaceHeld = useRef(false);
  const pendingStart = useRef<{ token: number; fromSpace: boolean } | null>(null);
  const sessionToken = useRef(0);
  const cancelled = useRef(false);
  const streamRef = useRef<MediaStream | null>(null);
  const selectedDeviceRef = useRef('');
  const statusRef = useRef(status);
  const microphoneOperation = useRef(0);
  const microphonePending = useRef<Promise<MediaStream | null> | null>(null);
  const mounted = useRef(true);
  statusRef.current = status;

  const stopRecording = () => {
    if (recorder.current?.state === 'recording') recorder.current.stop();
  };

  const cancelRecording = (message: string) => {
    sessionToken.current += 1;
    pendingStart.current = null;
    cancelled.current = true;
    const activeRecorder = recorder.current;
    if (activeRecorder?.state === 'recording') activeRecorder.stop();
    recorder.current = null;
    setStatus('ready');
    setNotice(message);
  };

  const sendTurn = async (audio: Blob, mode: SpeechMode, history: Message[] = messages) => {
    if (!audio.size) {
      setStatus('ready');
      setFailedTurn(null);
      setNotice('Не удалось записать звук. Попробуйте ещё раз.');
      return;
    }
    const form = new FormData();
    form.append('audio', audio, 'turn.webm');
    form.append('history', JSON.stringify(history));
    form.append('speech_mode', mode);
    setStatus('waiting');
    try {
      const response = await fetch('/v1/turns', { method: 'POST', body: form });
      if (!response.ok) {
        const retryableStatus = response.status === 408 || response.status === 425 || response.status === 429 || response.status >= 500;
        throw new Error(retryableStatus ? 'temporary turn failure' : 'unusable recording');
      }
      const result = await response.json() as { transcript: string; reply: string };
      setMessages((current) => [...current, { role: 'user', text: result.transcript }, { role: 'buddy', text: result.reply }]);
      setFailedTurn(null);
      setStatus('ready');
      setNotice('Реплика обработана.');
    } catch (error) {
      const retryable = !(error instanceof Error && error.message === 'unusable recording');
      setFailedTurn({ audio, history: [...history], speechMode: mode, retryable });
      setStatus('ready');
      setNotice(retryable ? 'Не удалось отправить запись. Повторите отправку или запишите новую реплику.' : 'Не удалось разобрать запись. Запишите реплику заново.');
    }
  };

  const showNextStarter = () => {
    setStarterIndex((current) => {
      const next = Math.floor(Math.random() * (conversationStarters.length - 1));
      return next < current ? next : next + 1;
    });
  };

  const copyMessage = async (text: string, index: number) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedMessage(index);
    } catch {
      setCopiedMessage(null);
      setNotice('Не удалось скопировать реплику. Попробуйте ещё раз.');
    }
  };

  const exportConversation = async () => {
    if (isExporting || messages.length === 0) return;
    setIsExporting(true);
    try {
      const result = await window.buddy.exportConversation([...messages]);
      if (result.status === 'saved') setNotice('Разговор сохранён.');
    } catch {
      setNotice('Не удалось сохранить разговор. Попробуйте ещё раз.');
    } finally {
      setIsExporting(false);
    }
  };

  const startNewConversation = () => {
    setMessages([]);
    setIsExporting(false);
    setStarterIndex(0);
    setFailedTurn(null);
    setCopiedMessage(null);
    setNotice('Новый разговор начат.');
  };

  const refreshMicrophones = async () => {
    const devices = await navigator.mediaDevices.enumerateDevices();
    if (mounted.current) setMicrophones(devices.filter((device) => device.kind === 'audioinput'));
  };

  const activateMicrophone = (deviceId?: string, replacementNotice?: string) => {
    const token = ++microphoneOperation.current;
    setSwitchingMicrophone(true);
    const operation = (async (): Promise<MediaStream | null> => {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: { ...(deviceId ? { deviceId: { exact: deviceId } } : {}), autoGainControl: false },
          video: false,
        });
        if (!mounted.current || token !== microphoneOperation.current) {
          stopStream(stream);
          return null;
        }
        const previous = streamRef.current;
        const actualDeviceId = stream.getAudioTracks()[0]?.getSettings().deviceId ?? deviceId ?? '';
        streamRef.current = stream;
        selectedDeviceRef.current = actualDeviceId;
        setMeterStream(stream);
        setSelectedDeviceId(actualDeviceId);
        if (previous && previous !== stream) stopStream(previous);
        if (replacementNotice) setNotice(replacementNotice);
        try {
          await refreshMicrophones();
        } catch {
          if (token === microphoneOperation.current) setNotice('Не удалось обновить список микрофонов.');
        }
        return stream;
      } catch {
        if (mounted.current && token === microphoneOperation.current) {
          if (!streamRef.current) {
            setMeterStream(null);
            selectedDeviceRef.current = '';
            setSelectedDeviceId('');
          }
          setNotice(replacementNotice
            ? 'Выбранный микрофон отключён, и доступной замены не найдено.'
            : 'Не удалось включить микрофон. Разрешите Buddy доступ: Системные настройки macOS → Конфиденциальность и безопасность → Микрофон.');
        }
        return null;
      } finally {
        if (mounted.current && token === microphoneOperation.current) setSwitchingMicrophone(false);
      }
    })();
    microphonePending.current = operation;
    void operation.then(() => {
      if (microphonePending.current === operation) microphonePending.current = null;
    });
    return operation;
  };

  const startRecording = async (fromSpace = false) => {
    if (status !== 'ready' || messages.length >= maxHistoryMessages) {
      if (messages.length >= maxHistoryMessages) setNotice('История заполнена. Начните новый разговор.');
      return;
    }
    const token = ++sessionToken.current;
    cancelled.current = false;
    pendingStart.current = { token, fromSpace };
    try {
      if (microphonePending.current) await microphonePending.current;
      let stream = streamRef.current;
      const track = stream?.getAudioTracks()[0];
      if (!stream || track?.readyState !== 'live' || (selectedDeviceRef.current && track?.getSettings().deviceId !== selectedDeviceRef.current)) {
        stream = await activateMicrophone(selectedDeviceRef.current || undefined);
      }
      if (!stream) throw new Error('microphone unavailable');
      if (pendingStart.current?.token !== token || (fromSpace && !spaceHeld.current)) return;
      pendingStart.current = null;
      const mediaRecorder = new MediaRecorder(stream);
      chunks.current = [];
      mediaRecorder.ondataavailable = (event) => { if (event.data.size) chunks.current.push(event.data); };
      mediaRecorder.onerror = () => {
        recorder.current = null;
        setStatus('ready');
        setNotice('Запись прервалась. Попробуйте ещё раз.');
      };
      mediaRecorder.onstop = () => {
        recorder.current = null;
        if (cancelled.current) return;
        const audio = new Blob(chunks.current, { type: mediaRecorder.mimeType || 'audio/webm' });
        void sendTurn(audio, speechMode);
      };
      recorder.current = mediaRecorder;
      mediaRecorder.start();
      setStatus('recording');
      setNotice('Идёт запись. Отпустите пробел или нажмите «Остановить и отправить».');
    } catch {
      pendingStart.current = null;
      setStatus('ready');
      setNotice('Не удалось включить микрофон. Разрешите Buddy доступ: Системные настройки macOS → Конфиденциальность и безопасность → Микрофон.');
    }
  };

  useEffect(() => {
    void fetch('/healthz').then((response) => {
      if (!response.ok) throw new Error('health check failed');
    }).catch(() => setNotice('Сервер Buddy недоступен. Запустите Go-сервис и откройте Buddy снова.'));
  }, []);

  useEffect(() => {
    mounted.current = true;
    void activateMicrophone();
    const devicesChanged = () => {
      void refreshMicrophones().catch(() => setNotice('Не удалось обновить список микрофонов.'));
    };
    navigator.mediaDevices.addEventListener('devicechange', devicesChanged);
    return () => {
      mounted.current = false;
      microphoneOperation.current += 1;
      navigator.mediaDevices.removeEventListener('devicechange', devicesChanged);
      if (streamRef.current) stopStream(streamRef.current);
      streamRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!meterStream) return;
    const track = meterStream.getAudioTracks()[0];
    if (!track) return;
    const interrupted = () => {
      if (streamRef.current !== meterStream) return;
      streamRef.current = null;
      selectedDeviceRef.current = '';
      setMeterStream(null);
      setSelectedDeviceId('');
      if (statusRef.current === 'recording' || pendingStart.current) {
        cancelRecording('Запись прервана: микрофон отключён.');
      }
      void activateMicrophone(undefined, 'Микрофон отключён. Выбрано доступное устройство.');
    };
    track.addEventListener('ended', interrupted);
    return () => track.removeEventListener('ended', interrupted);
  }, [meterStream]);

  useEffect(() => {
    const down = (event: KeyboardEvent) => {
      if (event.code !== 'Space' || event.repeat || spaceHeld.current || (event.target as HTMLElement)?.matches('button, input, textarea, select')) return;
      event.preventDefault(); spaceHeld.current = true; void startRecording(true);
    };
    const up = (event: KeyboardEvent) => {
      if (event.code !== 'Space' || !spaceHeld.current) return;
      event.preventDefault();
      spaceHeld.current = false;
      if (pendingStart.current?.fromSpace) {
        pendingStart.current = null;
        sessionToken.current += 1;
        return;
      }
      stopRecording();
    };
    const blur = () => {
      if (spaceHeld.current || pendingStart.current || recorder.current) {
        spaceHeld.current = false;
        cancelRecording('Запись отменена: окно Buddy больше не активно.');
      }
    };
    window.addEventListener('keydown', down); window.addEventListener('keyup', up); window.addEventListener('blur', blur);
    return () => { window.removeEventListener('keydown', down); window.removeEventListener('keyup', up); window.removeEventListener('blur', blur); };
  });

  const historyFull = messages.length >= maxHistoryMessages;

  return <main className="shell">
    <header>
      <h1 className="brand" aria-label="buddy" lang="en">
        <img src="/brand/bear.webp" width="51" height="56" alt="" />
        <img src="/brand/buddy.svg" width="116" height="40" alt="" />
      </h1>
      {messages.length > 0 && <button className="export-conversation" type="button" onClick={() => void exportConversation()} disabled={isExporting}>Экспортировать</button>}
      {historyFull && <button onClick={startNewConversation}>Новый разговор</button>}
    </header>
    <fieldset className="speech-mode">
      <legend>Режим речи</legend>
      <button type="button" aria-pressed={speechMode === 'simple'} onClick={() => setSpeechMode('simple')}>Простая речь</button>
      <button type="button" aria-pressed={speechMode === 'advanced'} onClick={() => setSpeechMode('advanced')}>Сложная речь</button>
    </fieldset>
    <section className="conversation" aria-live="polite">
      {messages.length === 0 ? status === 'ready' && <div className="empty starter">
        <p>Чтобы начать, скажите что-нибудь по-английски.</p>
        <p className="starter-question" lang="en">{conversationStarters[starterIndex]}</p>
        <button className="starter-next" onClick={showNextStarter}>Другой вопрос</button>
        <small>Можно ответить на вопрос или начать со своей темы.</small>
      </div> : messages.map((message, index) => <article className={`message ${message.role}`} key={`${message.role}-${index}`}>
        <div className="label">{message.role === 'user' ? 'Вы' : 'Buddy'}</div>
        <p lang="en">{message.text}</p>
        <div className="message-actions">
          <button className="copy-message" type="button" aria-label="Копировать реплику" title="Копировать реплику" onClick={() => void copyMessage(message.text, index)}>
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <rect x="9" y="9" width="11" height="11" rx="2" />
              <path d="M15 9V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h3" />
            </svg>
          </button>
          <span className="copy-feedback" aria-live="polite">{copiedMessage === index ? 'Скопировано' : ''}</span>
        </div>
      </article>)}
      {status === 'waiting' && <p className="waiting">Ждём ответ Buddy…</p>}
    </section>
    <footer>
      <button className={status === 'recording' ? 'recording' : ''} onClick={() => status === 'recording' ? stopRecording() : void startRecording()} disabled={status === 'waiting' || historyFull}>{status === 'recording' ? 'Остановить и отправить' : 'Записать'}</button>
      <label className="microphone-choice">Микрофон
        <select aria-label="Микрофон" aria-busy={switchingMicrophone} value={selectedDeviceId} disabled={status !== 'ready' || microphones.length === 0} onChange={(event) => void activateMicrophone(event.target.value)}>
          {microphones.map((device, index) => <option key={device.deviceId} value={device.deviceId}>{device.label || `Микрофон ${index + 1}`}</option>)}
        </select>
      </label>
      <MicrophoneMeter stream={meterStream} onUnavailable={() => setNotice('Индикатор микрофона недоступен, но запись продолжится.')} />
      {failedTurn?.retryable && <button onClick={() => void sendTurn(failedTurn.audio, failedTurn.speechMode, failedTurn.history)} disabled={status === 'waiting'}>Повторить</button>}
      {failedTurn && !failedTurn.retryable && <button onClick={() => setFailedTurn(null)} disabled={status === 'waiting'}>Записать заново</button>}
      <span>{status === 'recording' ? 'Говорите по-английски.' : 'Зажмите пробел, чтобы говорить. Отпустите, чтобы остановить запись.'}</span>
      {notice && <small>{notice}</small>}
    </footer>
  </main>;
}
