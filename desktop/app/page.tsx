'use client';

import { useEffect, useRef, useState } from 'react';
import { conversationStarters } from './conversation-starters';
import { companionById, companions, type CompanionId } from './companions';
import MicrophoneMeter from './microphone-meter';

type Message =
  | { role: 'user'; text: string }
  | { role: 'buddy'; text: string; companion: CompanionId };
type SpeechMode = 'simple' | 'advanced';
type Status = 'ready' | 'recording' | 'finalizing' | 'waiting';
type TurnContext = { history: Message[]; speechMode: SpeechMode; companion: CompanionId; token: number };
type FailedTurn =
  | (TurnContext & { stage: 'transcription'; audio: Blob; retryable: boolean })
  | (TurnContext & { stage: 'reply'; transcript: string });

const maxHistoryMessages = 100;
const recorderTimeslice = 1000;
const previewInterval = 1500;
const stopStream = (stream: MediaStream) => stream.getTracks().forEach((track) => track.stop());

export default function Home() {
  const [messages, setMessages] = useState<Message[]>([]);
  const [draft, setDraft] = useState('');
  const [speechMode, setSpeechMode] = useState<SpeechMode>('simple');
  const [selectedCompanion, setSelectedCompanion] = useState<CompanionId>('alice');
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
  const previewAbort = useRef<AbortController | null>(null);
  const previewTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const previewInFlight = useRef(false);
  const previewDirty = useRef(false);
  const lastPreviewAt = useRef(0);
  const replyInFlightToken = useRef<number | null>(null);
  const completedReplyToken = useRef<number | null>(null);
  const mounted = useRef(true);
  statusRef.current = status;

  function previewIsActive(token: number) {
    return sessionToken.current === token && statusRef.current === 'recording' && !cancelled.current;
  }

  async function runPreview(token: number) {
    previewTimer.current = null;
    if (!previewIsActive(token) || previewInFlight.current || chunks.current.length === 0) return;
    previewInFlight.current = true;
    previewDirty.current = false;
    lastPreviewAt.current = Date.now();
    const controller = new AbortController();
    previewAbort.current = controller;
    const form = new FormData();
    form.append('audio', new Blob(chunks.current, { type: recorder.current?.mimeType || 'audio/webm' }), 'turn.webm');
    try {
      const response = await fetch('/v1/transcriptions', { method: 'POST', body: form, signal: controller.signal });
      if (!response.ok) return;
      const result = await response.json() as { transcript: string };
      if (previewIsActive(token) && result.transcript.trim()) setDraft(result.transcript);
    } catch {
      // A preview is optional; finalization still uses the complete recording.
    } finally {
      previewInFlight.current = false;
      if (previewAbort.current === controller) previewAbort.current = null;
      if (previewDirty.current && previewIsActive(token)) queuePreview(token);
    }
  }

  function queuePreview(token: number) {
    previewDirty.current = true;
    if (!previewIsActive(token) || previewInFlight.current || previewTimer.current) return;
    const delay = Math.max(0, previewInterval - (Date.now() - lastPreviewAt.current));
    if (delay > 0) {
      previewTimer.current = setTimeout(() => void runPreview(token), delay);
    } else {
      void runPreview(token);
    }
  }

  const stopPreviews = () => {
    if (previewTimer.current) clearTimeout(previewTimer.current);
    previewTimer.current = null;
    previewAbort.current?.abort();
    previewAbort.current = null;
    previewDirty.current = false;
  };

  const stopRecording = () => {
    if (recorder.current?.state !== 'recording') return;
    statusRef.current = 'finalizing';
    setStatus('finalizing');
    stopPreviews();
    recorder.current.requestData();
    recorder.current.stop();
  };

  const cancelRecording = (message: string) => {
    sessionToken.current += 1;
    pendingStart.current = null;
    cancelled.current = true;
    stopPreviews();
    const activeRecorder = recorder.current;
    if (activeRecorder?.state === 'recording') activeRecorder.stop();
    recorder.current = null;
    setDraft('');
    statusRef.current = 'ready';
    setStatus('ready');
    setNotice(message);
  };

  const sendReply = async (transcript: string, context: TurnContext) => {
    const { history, speechMode, companion, token } = context;
    if (token !== sessionToken.current || replyInFlightToken.current === token || completedReplyToken.current === token) return;
    replyInFlightToken.current = token;
    statusRef.current = 'waiting';
    setStatus('waiting');
    try {
      const response = await fetch('/v1/replies', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          history: history.map(({ role, text }) => ({ role, text })),
          transcript,
          speech_mode: speechMode,
          companion,
        }),
      });
      if (token !== sessionToken.current) return;
      if (!response.ok) throw new Error('temporary reply failure');
      const result = await response.json() as { reply: string };
      if (token !== sessionToken.current || completedReplyToken.current === token) return;
      completedReplyToken.current = token;
      setMessages((current) => [...current, { role: 'buddy', text: result.reply, companion }]);
      setFailedTurn(null);
      statusRef.current = 'ready';
      setStatus('ready');
      setNotice('Реплика обработана.');
    } catch {
      if (token !== sessionToken.current) return;
      setFailedTurn({ stage: 'reply', transcript, history: [...history], speechMode, companion, token });
      statusRef.current = 'ready';
      setStatus('ready');
      setNotice('Buddy не смог подготовить ответ. Повторите без новой записи.');
    } finally {
      if (replyInFlightToken.current === token) replyInFlightToken.current = null;
    }
  };

  const finalizeTurn = async (audio: Blob, context: TurnContext) => {
    const { history, speechMode, companion, token } = context;
    if (token !== sessionToken.current) return;
    if (!audio.size) {
      setDraft('');
      statusRef.current = 'ready';
      setStatus('ready');
      setFailedTurn(null);
      setNotice('Не удалось записать звук. Попробуйте ещё раз.');
      return;
    }
    statusRef.current = 'finalizing';
    setStatus('finalizing');
    const form = new FormData();
    form.append('audio', audio, 'turn.webm');
    try {
      const response = await fetch('/v1/transcriptions', { method: 'POST', body: form });
      if (token !== sessionToken.current) return;
      if (!response.ok) {
        const retryable = response.status === 408 || response.status === 425 || response.status === 429 || response.status >= 500;
        setFailedTurn({ stage: 'transcription', audio, history: [...history], speechMode, companion, token, retryable });
        if (!retryable) setDraft('');
        statusRef.current = 'ready';
        setStatus('ready');
        setNotice(retryable ? 'Не удалось отправить запись. Повторите отправку или запишите новую реплику.' : 'Не удалось разобрать запись. Запишите реплику заново.');
        return;
      }
      const result = await response.json() as { transcript: string };
      if (token !== sessionToken.current) return;
      setDraft('');
      setFailedTurn(null);
      setMessages((current) => [...current, { role: 'user', text: result.transcript }]);
      await sendReply(result.transcript, context);
    } catch {
      if (token !== sessionToken.current) return;
      setFailedTurn({ stage: 'transcription', audio, history: [...history], speechMode, companion, token, retryable: true });
      statusRef.current = 'ready';
      setStatus('ready');
      setNotice('Не удалось отправить запись. Повторите отправку или запишите новую реплику.');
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
    if (failedTurn?.stage === 'reply') return;
    if (status !== 'ready' || messages.length >= maxHistoryMessages) {
      if (messages.length >= maxHistoryMessages) setNotice('История заполнена. Начните новый разговор.');
      return;
    }
    const token = ++sessionToken.current;
    cancelled.current = false;
    setFailedTurn(null);
    setDraft('');
    previewDirty.current = false;
    lastPreviewAt.current = 0;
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
      mediaRecorder.ondataavailable = (event) => {
        if (event.data.size) {
          chunks.current.push(event.data);
          queuePreview(token);
        }
      };
      mediaRecorder.onerror = () => {
        recorder.current = null;
        setStatus('ready');
        setNotice('Запись прервалась. Попробуйте ещё раз.');
      };
      mediaRecorder.onstop = () => {
        recorder.current = null;
        if (cancelled.current) return;
        const audio = new Blob(chunks.current, { type: mediaRecorder.mimeType || 'audio/webm' });
        void finalizeTurn(audio, { history: messages, speechMode, companion: selectedCompanion, token });
      };
      recorder.current = mediaRecorder;
      mediaRecorder.start(recorderTimeslice);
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
    <fieldset className="companion-choice">
      <legend>Собеседник</legend>
      <div className="companion-options">
        {companions.map((companion) => <button
          className="companion-option"
          data-companion={companion.id}
          type="button"
          aria-pressed={selectedCompanion === companion.id}
          key={companion.id}
          onClick={() => setSelectedCompanion(companion.id)}
        >
          <img src={companion.avatar} width="56" height="56" alt="" />
          <span className="companion-copy">
            <strong>{companion.name}</strong>
            <small>{companion.description}</small>
          </span>
        </button>)}
      </div>
    </fieldset>
    <section className="conversation" aria-live="polite">
      {messages.length === 0 ? status === 'ready' && <div className="empty starter">
        <p>Чтобы начать, скажите что-нибудь по-английски.</p>
        <p className="starter-question" lang="en">{conversationStarters[starterIndex]}</p>
        <button className="starter-next" onClick={showNextStarter}>Другой вопрос</button>
        <small>Можно ответить на вопрос или начать со своей темы.</small>
      </div> : messages.map((message, index) => <article className={`message ${message.role}`} data-companion={message.role === 'buddy' ? message.companion : undefined} key={`${message.role}-${index}`}>
        <div className="label">
          {message.role === 'user' ? 'Вы' : <>
            <img className="message-avatar" src={companionById(message.companion).avatar} width="28" height="28" alt="" />
            <span>{companionById(message.companion).name}</span>
          </>}
        </div>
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
      {draft && <article className="message user draft" data-testid="transcription-draft" aria-live="off">
        <div className="label">Черновик</div>
        <p lang="en">{draft}</p>
      </article>}
      {status === 'finalizing' && <p className="waiting">Уточняем транскрипт…</p>}
      {status === 'waiting' && <p className="waiting">Buddy готовит ответ</p>}
    </section>
    <footer>
      <button className={status === 'recording' ? 'recording' : ''} onClick={() => status === 'recording' ? stopRecording() : void startRecording()} disabled={status !== 'ready' && status !== 'recording' || failedTurn?.stage === 'reply' || historyFull}>{status === 'recording' ? 'Остановить и отправить' : 'Записать'}</button>
      <label className="microphone-choice">Микрофон
        <select aria-label="Микрофон" aria-busy={switchingMicrophone} value={selectedDeviceId} disabled={status !== 'ready' || microphones.length === 0} onChange={(event) => void activateMicrophone(event.target.value)}>
          {microphones.map((device, index) => <option key={device.deviceId} value={device.deviceId}>{device.label || `Микрофон ${index + 1}`}</option>)}
        </select>
      </label>
      <MicrophoneMeter stream={meterStream} onUnavailable={() => setNotice('Индикатор микрофона недоступен, но запись продолжится.')} />
      {failedTurn?.stage === 'transcription' && failedTurn.retryable && <button onClick={() => void finalizeTurn(failedTurn.audio, failedTurn)} disabled={status !== 'ready'}>Повторить</button>}
      {failedTurn?.stage === 'reply' && <button onClick={() => void sendReply(failedTurn.transcript, failedTurn)} disabled={status !== 'ready'}>Повторить</button>}
      {failedTurn?.stage === 'transcription' && !failedTurn.retryable && <button onClick={() => setFailedTurn(null)} disabled={status !== 'ready'}>Записать заново</button>}
      <span>{status === 'recording' ? 'Говорите по-английски.' : 'Зажмите пробел, чтобы говорить. Отпустите, чтобы остановить запись.'}</span>
      {notice && <small>{notice}</small>}
    </footer>
  </main>;
}
