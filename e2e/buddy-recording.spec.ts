import {
  _electron as electron,
  expect,
  test,
  type ElectronApplication,
  type Page,
} from "@playwright/test";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createConnection } from "node:net";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";

const root = resolve(import.meta.dirname, "..");
const webDir = join(root, "desktop", "out");
const electronDir = join(root, "desktop", "node_modules", "electron");
const wav = join(import.meta.dirname, "fixtures", "speech.wav");
const origin = "http://127.0.0.1:8080";
const demoSlowMo = process.env.BUDDY_E2E_DEMO === "1" ? 150 : 0;
const videoDir = process.env.BUDDY_E2E_VIDEO_DIR;

async function demoPause(): Promise<void> {
  if (demoSlowMo)
    await new Promise((resolvePause) => setTimeout(resolvePause, demoSlowMo));
}

async function closeBuddy(
  app: ElectronApplication | undefined,
  scenarioIds: string,
): Promise<void> {
  if (!app) return;
  const video = videoDir ? app.windows()[0]?.video() : undefined;
  await app.close();
  if (videoDir && video) {
    await video.saveAs(join(videoDir, `e2e-${scenarioIds}.webm`));
    await video.delete();
  }
}

function electronExecutable(): string {
  return process.platform === "darwin"
    ? join(electronDir, "dist", "Electron.app", "Contents", "MacOS", "Electron")
    : join(electronDir, "dist", "electron");
}

async function portIsFree(): Promise<boolean> {
  return new Promise((resolveFree) => {
    const socket = createConnection({ host: "127.0.0.1", port: 8080 });
    socket.once("connect", () => {
      socket.destroy();
      resolveFree(false);
    });
    socket.once("error", () => resolveFree(true));
  });
}

async function waitForHealth(): Promise<void> {
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${origin}/healthz`);
      if (response.ok) return;
    } catch {
      /* The process is still starting. */
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  }
  throw new Error("Go service did not become ready within 8 seconds");
}

async function stopProcess(child: ChildProcess | undefined): Promise<void> {
  if (!child || child.exitCode !== null) return;
  child.kill("SIGTERM");
  await new Promise<void>((resolveExit) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolveExit();
    }, 2_000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolveExit();
    });
  });
}

async function startGo(scratch: string): Promise<ChildProcess> {
  if (!(await portIsFree()))
    throw new Error("127.0.0.1:8080 is already in use");
  const binary = join(scratch, "buddy-server");
  execFileSync("go", ["build", "-tags", "e2e", "-o", binary, "."], {
    cwd: join(root, "server"),
    stdio: "pipe",
  });
  const child = spawn(binary, ["-web", webDir], {
    cwd: root,
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr?.setEncoding("utf8");
  try {
    await waitForHealth();
    return child;
  } catch (error) {
    await stopProcess(child);
    throw error;
  }
}

async function launchBuddy(userDataDir: string): Promise<ElectronApplication> {
  const app = await electron.launch({
    executablePath: electronExecutable(),
    slowMo: demoSlowMo,
    args: [
      join(root, "desktop"),
      "--enable-sandbox",
      "--use-fake-device-for-media-stream",
      "--use-fake-ui-for-media-stream",
      `--use-file-for-fake-audio-capture=${wav}`,
      `--user-data-dir=${userDataDir}`,
    ],
    env: { ...process.env, ELECTRON_ENABLE_LOGGING: "0" },
    ...(videoDir
      ? { recordVideo: { dir: videoDir, size: { width: 1280, height: 720 } } }
      : {}),
  });
  const args = app.process().spawnargs;
  expect(args, "Electron must run with sandbox enabled").toContain(
    "--enable-sandbox",
  );
  expect(args.join(" ")).not.toMatch(/--(?:no|disable)-sandbox/);
  await demoPause();
  return app;
}

async function completeVoiceTurn(page: Page, historyWillBeFull = false): Promise<void> {
  await page.locator(".conversation").click();
  const response = page.waitForResponse(
    (value) => value.url().endsWith("/v1/replies") && value.status() === 200,
  );
  await page.keyboard.down("Space");
  await expect(page.getByRole("button", { name: "Остановить и отправить" })).toBeVisible();
  await page.waitForTimeout(150);
  await page.keyboard.up("Space");
  await response;
  if (historyWillBeFull) {
    await expect(page.getByRole("button", { name: "Новый разговор" })).toBeVisible();
  } else {
    await expect(page.getByRole("button", { name: "Записать" })).toBeEnabled();
  }
}

async function installControlledMeter(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const state = window as typeof window & { meterAmplitude?: number; meterFrames?: number };
    state.meterAmplitude = 0.2;
    state.meterFrames = 0;
    const nextFrame = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = (callback) => nextFrame((time) => {
      state.meterFrames = (state.meterFrames ?? 0) + 1;
      callback(time);
    });
    class ControlledAudioContext {
      createMediaStreamSource() {
        return { connect: () => undefined, disconnect: () => undefined };
      }
      createAnalyser() {
        return {
          fftSize: 2048,
          smoothingTimeConstant: 0,
          disconnect: () => undefined,
          getFloatTimeDomainData: (samples: Float32Array) => {
            const amplitude = state.meterAmplitude ?? 0;
            for (let index = 0; index < samples.length; index += 1) {
              samples[index] = Math.sin(index * 0.1) * amplitude;
            }
          },
        };
      }
      close() {
        return Promise.resolve();
      }
    }
    (window as unknown as { AudioContext: typeof ControlledAudioContext }).AudioContext = ControlledAudioContext;
  });
  await page.reload();
}

type ControlledRecorder = {
  state: "inactive" | "recording";
  mimeType: string;
  timeslice?: number;
  ondataavailable: ((event: BlobEvent) => void) | null;
  onstop: (() => void) | null;
  onerror: (() => void) | null;
  start(timeslice?: number): void;
  requestData(): void;
  stop(): void;
  emit(text: string): void;
};

type TranscriptionHarness = { recorders: ControlledRecorder[] };

async function installTranscriptionHarness(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const state: TranscriptionHarness = { recorders: [] };
    (window as unknown as { transcriptionHarness: TranscriptionHarness }).transcriptionHarness = state;
    class ControlledRecorderImpl implements ControlledRecorder {
      state: "inactive" | "recording" = "inactive";
      mimeType = "audio/webm";
      timeslice?: number;
      ondataavailable: ((event: BlobEvent) => void) | null = null;
      onstop: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(_stream: MediaStream) { state.recorders.push(this); }
      start(timeslice?: number) {
        this.timeslice = timeslice;
        this.state = "recording";
      }
      requestData() {}
      stop() {
        this.state = "inactive";
        this.onstop?.();
      }
      emit(text: string) {
        const data = new Blob([text], { type: this.mimeType });
        this.ondataavailable?.({ data } as BlobEvent);
      }
    }
    (window as unknown as { MediaRecorder: typeof ControlledRecorderImpl }).MediaRecorder = ControlledRecorderImpl;
  });
  await page.reload();
}

async function emitRecordingChunk(page: Page, text: string): Promise<void> {
  await expect(page.getByRole("button", { name: "Остановить и отправить" })).toBeVisible();
  await page.evaluate((value) => {
    const harness = (window as unknown as { transcriptionHarness: TranscriptionHarness }).transcriptionHarness;
    harness.recorders.at(-1)?.emit(value);
  }, text);
}

async function setMeterAmplitude(page: Page, amplitude: number): Promise<void> {
  await page.evaluate((value) => {
    (window as typeof window & { meterAmplitude?: number }).meterAmplitude = value;
  }, amplitude);
}

type VirtualMicrophone = { deviceId: string; label: string; amplitude: number };
type MicrophoneHarness = {
  devices: VirtualMicrophone[];
  defaultDeviceId: string;
  requests: string[];
  recorderDevices: string[];
  delays: Record<string, number>;
  failures: Record<string, boolean>;
  streams: Record<string, MediaStream[]>;
  emitDeviceChange: () => void;
};

async function installMicrophoneHarness(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const nativeGetUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    const NativeRecorder = window.MediaRecorder;
    const listeners = new Set<(event: Event) => void>();
    const state: MicrophoneHarness = {
      devices: [
        { deviceId: "built-in", label: "Встроенный микрофон", amplitude: 0.005 },
        { deviceId: "headset", label: "Гарнитура", amplitude: 0.5 },
      ],
      defaultDeviceId: "built-in",
      requests: [],
      recorderDevices: [],
      delays: {},
      failures: {},
      streams: {},
      emitDeviceChange: () => listeners.forEach((listener) => listener(new Event("devicechange"))),
    };
    (window as unknown as { microphoneHarness: MicrophoneHarness }).microphoneHarness = state;

    const openStream = async (deviceId: string) => {
      const stream = await nativeGetUserMedia({ audio: true, video: false });
      Object.defineProperty(stream, "microphoneDeviceId", { value: deviceId });
      const track = stream.getAudioTracks()[0];
      const settings = track.getSettings.bind(track);
      track.getSettings = () => ({ ...settings(), deviceId });
      (state.streams[deviceId] ??= []).push(stream);
      return stream;
    };
    Object.defineProperty(navigator, "mediaDevices", {
      value: {
        getUserMedia: async (constraints: MediaStreamConstraints) => {
          const audio = constraints.audio as MediaTrackConstraints;
          const exact = audio?.deviceId;
          const deviceId = typeof exact === "object" && !Array.isArray(exact) && "exact" in exact
            ? String(exact.exact)
            : state.defaultDeviceId;
          state.requests.push(deviceId);
          const delay = state.delays[deviceId] ?? 0;
          if (delay) await new Promise((resolveDelay) => setTimeout(resolveDelay, delay));
          if (state.failures[deviceId]) throw new DOMException("missing", "NotFoundError");
          return openStream(deviceId);
        },
        enumerateDevices: async () => state.devices.map((device) => ({
          deviceId: device.deviceId,
          groupId: "audio",
          kind: "audioinput",
          label: device.label,
          toJSON: () => ({}),
        })),
        addEventListener: (type: string, listener: (event: Event) => void) => {
          if (type === "devicechange") listeners.add(listener);
        },
        removeEventListener: (type: string, listener: (event: Event) => void) => {
          if (type === "devicechange") listeners.delete(listener);
        },
      },
    });
    window.MediaRecorder = new Proxy(NativeRecorder, {
      construct(target, args) {
        const stream = args[0] as MediaStream & { microphoneDeviceId?: string };
        state.recorderDevices.push(stream.microphoneDeviceId ?? "unknown");
        return Reflect.construct(target, args);
      },
    });
    class DeviceAudioContext {
      private deviceId = state.defaultDeviceId;
      createMediaStreamSource(stream: MediaStream & { microphoneDeviceId?: string }) {
        this.deviceId = stream.microphoneDeviceId ?? state.defaultDeviceId;
        return { connect: () => undefined, disconnect: () => undefined };
      }
      createAnalyser() {
        return {
          fftSize: 2048,
          smoothingTimeConstant: 0,
          disconnect: () => undefined,
          getFloatTimeDomainData: (samples: Float32Array) => {
            const amplitude = state.devices.find((device) => device.deviceId === this.deviceId)?.amplitude ?? 0;
            for (let index = 0; index < samples.length; index += 1) samples[index] = Math.sin(index * 0.1) * amplitude;
          },
        };
      }
      close() { return Promise.resolve(); }
    }
    (window as unknown as { AudioContext: typeof DeviceAudioContext }).AudioContext = DeviceAudioContext;
  });
  await page.reload();
}

type SaveDialogStub = { canceled: boolean; filePath?: string };

async function stubSaveDialog(app: ElectronApplication, result: SaveDialogStub): Promise<void> {
  await app.evaluate(({ dialog }, stub) => {
    const state = globalThis as typeof globalThis & {
      buddySaveDialogCalls?: number;
      buddySaveDialogOptions?: unknown;
    };
    state.buddySaveDialogCalls = 0;
    state.buddySaveDialogOptions = undefined;
    dialog.showSaveDialog = async (windowOrOptions, options) => {
      state.buddySaveDialogCalls = (state.buddySaveDialogCalls ?? 0) + 1;
      state.buddySaveDialogOptions = options ?? windowOrOptions;
      return { canceled: stub.canceled, filePath: stub.filePath ?? "" };
    };
  }, result);
}

async function saveDialogState(app: ElectronApplication): Promise<{ calls: number; options: unknown }> {
  return app.evaluate(() => {
    const state = globalThis as typeof globalThis & {
      buddySaveDialogCalls?: number;
      buddySaveDialogOptions?: unknown;
    };
    return {
      calls: state.buddySaveDialogCalls ?? 0,
      options: state.buddySaveDialogOptions,
    };
  });
}

test("[SD-009] shows a prepared English question in the empty conversation", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    const question = page.locator(".starter-question");
    await expect(question).toHaveText("What is your favorite way to spend a weekend?");
    await expect(question).toHaveAttribute("lang", "en");
    await expect(page.getByRole("button", { name: "Другой вопрос" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Записать" })).toBeVisible();
  } finally {
    await closeBuddy(app, "SD-009");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-010] replaces the question without a network request", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    const question = page.locator(".starter-question");
    const initial = "What is your favorite way to spend a weekend?";
    await expect(question).toHaveText(initial);
    const requests: string[] = [];
    page.on("request", (request) => requests.push(request.url()));
    await page.getByRole("button", { name: "Другой вопрос" }).click();
    await expect(question).toBeVisible();
    await expect(question).not.toHaveText(initial);
    expect(requests).toEqual([]);
  } finally {
    await closeBuddy(app, "SD-010");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-011] sends an own-topic first turn with empty history", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await expect(page.locator(".starter-question")).toBeVisible();
    await page.getByRole("button", { name: "Записать" }).click();
    await expect(page.getByRole("button", { name: "Остановить и отправить" })).toBeVisible();
    await page.waitForTimeout(150);
    const response = page.waitForResponse(
      (value) => value.url().endsWith("/v1/replies") && value.status() === 200,
    );
    await page.getByRole("button", { name: "Остановить и отправить" }).click();
    const result = await response;
    const history = JSON.parse(await result.headerValue("x-e2e-history") ?? "undefined") ?? [];
    expect(history).toEqual([]);
    await expect(page.getByText("That sounds great!", { exact: true })).toBeVisible();
  } finally {
    await closeBuddy(app, "SD-011");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-012] hides the starter while recording, waiting, and after the reply", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    const starter = page.locator(".starter");
    await expect(starter).toBeVisible();
    let releaseTurn: () => void = () => {};
    const turnGate = new Promise<void>((resolveGate) => { releaseTurn = resolveGate; });
    await page.route("**/v1/replies", async (route) => {
      await turnGate;
      await route.continue();
    });
    await page.getByRole("button", { name: "Записать" }).click();
    await expect(page.getByRole("button", { name: "Остановить и отправить" })).toBeVisible();
    await expect(starter).toHaveCount(0);
    await page.waitForTimeout(150);
    const response = page.waitForResponse(
      (value) => value.url().endsWith("/v1/replies") && value.status() === 200,
    );
    await page.getByRole("button", { name: "Остановить и отправить" }).click();
    await expect(page.getByText("Buddy готовит ответ")).toBeVisible();
    await expect(starter).toHaveCount(0);
    releaseTurn();
    await response;
    await expect(page.getByText("That sounds great!", { exact: true })).toBeVisible();
    await expect(starter).toHaveCount(0);
  } finally {
    await closeBuddy(app, "SD-012");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-044] shows distinct companion cards with Alice selected by default", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    const cards = page.locator(".companion-option");
    await expect(cards).toHaveCount(2);
    await expect(cards.filter({ hasText: "Алиса" })).toHaveAttribute("aria-pressed", "true");
    await expect(cards.filter({ hasText: "Боб" })).toHaveAttribute("aria-pressed", "false");
    const descriptions = await cards.locator("small").allTextContents();
    expect(descriptions.every((description) => description.length > 0)).toBe(true);
    expect(new Set(descriptions).size).toBe(2);
    await expect(cards.locator("img")).toHaveCount(2);
    expect(await cards.locator("img").evaluateAll((images) => images.map((image) => image.getAttribute("src")))).toEqual([
      "/companions/alice.svg",
      "/companions/bob.svg",
    ]);
    await expect(page.getByRole("button", { name: "Записать", exact: true })).toBeEnabled();
  } finally {
    await closeBuddy(app, "SD-044");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-045] uses Bob for the first reply when selected", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await page.locator('.companion-option[data-companion="bob"]').click();
    await completeVoiceTurn(page);
    const reply = page.locator('.message.buddy[data-companion="bob"]');
    await expect(reply).toHaveCount(1);
    await expect(reply.locator(".label")).toHaveText("Боб");
    await expect(reply.locator(".message-avatar")).toHaveAttribute("src", "/companions/bob.svg");
    await expect(reply).toContainText("Bob is ready to talk about that.");
  } finally {
    await closeBuddy(app, "SD-045");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-046] switches companions without rewriting history or a delayed reply", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await completeVoiceTurn(page);
    await page.locator('.companion-option[data-companion="bob"]').click();
    let releaseReply: () => void = () => {};
    const replyGate = new Promise<void>((resolveGate) => { releaseReply = resolveGate; });
    await page.route("**/v1/replies", async (route) => {
      await replyGate;
      await route.continue();
    });
    const secondRequest = page.waitForRequest((request) => request.url().endsWith("/v1/replies"));
    await page.getByRole("button", { name: "Записать", exact: true }).click();
    await expect(page.getByRole("button", { name: "Остановить и отправить" })).toBeVisible();
    await page.waitForTimeout(150);
    await page.getByRole("button", { name: "Остановить и отправить" }).click();
    const request = await secondRequest;
    expect(request.postDataJSON()).toEqual({
      history: [
        { role: "user", text: "I like to practice English" },
        { role: "buddy", text: "That sounds great!" },
      ],
      transcript: "I like to practice English",
      speech_mode: "simple",
      companion: "bob",
    });
    await page.locator('.companion-option[data-companion="alice"]').click();
    const response = page.waitForResponse((value) => value.url().endsWith("/v1/replies") && value.status() === 200);
    releaseReply();
    await response;
    const replies = page.locator(".message.buddy");
    await expect(replies).toHaveCount(2);
    await expect(replies.nth(0)).toHaveAttribute("data-companion", "alice");
    await expect(replies.nth(0).locator(".label")).toHaveText("Алиса");
    await expect(replies.nth(0).locator(".message-avatar")).toHaveAttribute("src", "/companions/alice.svg");
    await expect(replies.nth(1)).toHaveAttribute("data-companion", "bob");
    await expect(replies.nth(1).locator(".label")).toHaveText("Боб");
    await expect(page.locator('.companion-option[data-companion="alice"]')).toHaveAttribute("aria-pressed", "true");
  } finally {
    await closeBuddy(app, "SD-046");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-001][SD-002][SD-005] sends one voice turn after Space keyup through Go", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await installTranscriptionHarness(page);
    await expect(page).toHaveTitle("Buddy");
    await expect(
      page.getByText("Чтобы начать, скажите что-нибудь по-английски."),
    ).toBeVisible();

    await expect(
      page.getByText(
        "Перед первой отправкой запись и текст диалога будут переданы в Groq для обработки.",
      ),
    ).toBeVisible();
    await expect(page.getByRole("button", { name: "Простая речь" })).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByRole("button", { name: "Сложная речь" })).toHaveAttribute("aria-pressed", "false");
    await page.locator(".conversation").click();
    const requests: string[] = [];
    page.on("request", (request) => {
      const url = new URL(request.url());
      if (url.pathname === "/v1/transcriptions" || url.pathname === "/v1/replies") requests.push(`${request.method()} ${url.pathname}`);
    });
    await page.keyboard.down("Space");
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toBeVisible();
    await page.waitForTimeout(150);
    expect(requests).toEqual([]);
    const response = page.waitForResponse(
      (value) => value.url().endsWith("/v1/replies") && value.status() === 200,
    );
    await emitRecordingChunk(page, "recorded-audio");
    await page.keyboard.up("Space");
    await response;
    expect(requests.filter((request) => request.endsWith("/v1/replies"))).toEqual(["POST /v1/replies"]);
    expect(requests.filter((request) => request.endsWith("/v1/transcriptions")).length).toBeGreaterThan(0);
    await expect(page.getByText("I like to practice English")).toBeVisible();
    await expect(page.getByText("That sounds great!")).toBeVisible();
    const conversationText = await page.locator(".conversation").innerText();
    expect(conversationText.indexOf("I like to practice English")).toBeLessThan(
      conversationText.indexOf("That sounds great!"),
    );
  } finally {
    await closeBuddy(app, "SD-001-SD-002-SD-005");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-037] shows the first words before Space is released", async () => {
  process.env.BUDDY_E2E_LIVE_TRANSCRIPT = "1";
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await installTranscriptionHarness(page);
    await page.locator(".conversation").click();
    await page.keyboard.down("Space");
    await emitRecordingChunk(page, "first-prefix");
    await expect(page.getByTestId("transcription-draft")).toHaveText("ЧерновикI like to practice French");
    await expect(page.getByRole("button", { name: "Остановить и отправить" })).toBeVisible();
    await expect(page.locator(".message.user:not(.draft)")).toHaveCount(0);
    const response = page.waitForResponse((value) => value.url().endsWith("/v1/replies") && value.status() === 200);
    await page.keyboard.up("Space");
    await response;
  } finally {
    delete process.env.BUDDY_E2E_LIVE_TRANSCRIPT;
    await closeBuddy(app, "SD-037");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-038] shows the first words during button recording", async () => {
  process.env.BUDDY_E2E_LIVE_TRANSCRIPT = "1";
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await installTranscriptionHarness(page);
    await page.getByRole("button", { name: "Записать", exact: true }).click();
    await emitRecordingChunk(page, "first-prefix");
    await expect(page.getByTestId("transcription-draft")).toContainText("I like to practice French");
    await expect(page.getByRole("button", { name: "Остановить и отправить" })).toBeVisible();
    const response = page.waitForResponse((value) => value.url().endsWith("/v1/replies") && value.status() === 200);
    await page.getByRole("button", { name: "Остановить и отправить" }).click();
    await response;
  } finally {
    delete process.env.BUDDY_E2E_LIVE_TRANSCRIPT;
    await closeBuddy(app, "SD-038");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-039] replaces one draft with corrected and extended text", async () => {
  process.env.BUDDY_E2E_LIVE_TRANSCRIPT = "1";
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await installTranscriptionHarness(page);
    await page.getByRole("button", { name: "Записать", exact: true }).click();
    await emitRecordingChunk(page, "first-prefix");
    const draft = page.getByTestId("transcription-draft");
    await expect(draft).toContainText("I like to practice French");
    await page.waitForTimeout(1600);
    await emitRecordingChunk(page, "extended-prefix");
    await expect(draft).toContainText("I like to practice English");
    await expect(draft).toHaveCount(1);
    await expect(draft).not.toContainText("French");
    await expect(page.locator(".message.user:not(.draft)")).toHaveCount(0);
    const response = page.waitForResponse((value) => value.url().endsWith("/v1/replies") && value.status() === 200);
    await page.getByRole("button", { name: "Остановить и отправить" }).click();
    await response;
  } finally {
    delete process.env.BUDDY_E2E_LIVE_TRANSCRIPT;
    await closeBuddy(app, "SD-039");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-040] a speech pause does not finalize the turn", async () => {
  process.env.BUDDY_E2E_LIVE_TRANSCRIPT = "1";
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await installTranscriptionHarness(page);
    const replies: string[] = [];
    page.on("request", (request) => {
      if (request.url().endsWith("/v1/replies")) replies.push(request.method());
    });
    await page.getByRole("button", { name: "Записать", exact: true }).click();
    await emitRecordingChunk(page, "first-prefix");
    await expect(page.getByTestId("transcription-draft")).toContainText("I like to practice French");
    await page.waitForTimeout(1700);
    expect(replies).toEqual([]);
    await expect(page.getByRole("button", { name: "Остановить и отправить" })).toBeVisible();
    await expect(page.getByTestId("transcription-draft")).toBeVisible();
    const response = page.waitForResponse((value) => value.url().endsWith("/v1/replies") && value.status() === 200);
    await page.getByRole("button", { name: "Остановить и отправить" }).click();
    await response;
  } finally {
    delete process.env.BUDDY_E2E_LIVE_TRANSCRIPT;
    await closeBuddy(app, "SD-040");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-041] stopping replaces the draft with one final transcript", async () => {
  process.env.BUDDY_E2E_LIVE_TRANSCRIPT = "1";
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await installTranscriptionHarness(page);
    let releaseReply: () => void = () => {};
    const replyGate = new Promise<void>((resolveGate) => { releaseReply = resolveGate; });
    await page.route("**/v1/replies", async (route) => {
      await replyGate;
      await route.continue();
    });
    await page.getByRole("button", { name: "Записать", exact: true }).click();
    await emitRecordingChunk(page, "first-prefix");
    await expect(page.getByTestId("transcription-draft")).toContainText("I like to practice French");
    const response = page.waitForResponse((value) => value.url().endsWith("/v1/replies") && value.status() === 200);
    await page.getByRole("button", { name: "Остановить и отправить" }).click();
    await expect(page.getByText("Buddy готовит ответ", { exact: true })).toBeVisible();
    await expect(page.locator(".message.user:not(.draft)")).toContainText("I like to practice English");
    await expect(page.getByTestId("transcription-draft")).toHaveCount(0);
    releaseReply();
    await response;
    await expect(page.locator(".message.user:not(.draft)")).toHaveCount(1);
    await expect(page.locator(".message.buddy")).toHaveCount(1);
  } finally {
    delete process.env.BUDDY_E2E_LIVE_TRANSCRIPT;
    await closeBuddy(app, "SD-041");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-042] cancellation removes the draft and ignores a late preview", async () => {
  process.env.BUDDY_E2E_LIVE_TRANSCRIPT = "1";
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await installTranscriptionHarness(page);
    let transcriptionCalls = 0;
    let releasePreview: () => void = () => {};
    const previewGate = new Promise<void>((resolveGate) => { releasePreview = resolveGate; });
    const replies: string[] = [];
    page.on("request", (request) => {
      if (request.url().endsWith("/v1/replies")) replies.push(request.method());
    });
    await page.route("**/v1/transcriptions", async (route) => {
      transcriptionCalls += 1;
      if (transcriptionCalls === 2) await previewGate;
      await route.continue();
    });
    await page.getByRole("button", { name: "Записать", exact: true }).click();
    await emitRecordingChunk(page, "first-prefix");
    await expect(page.getByTestId("transcription-draft")).toContainText("I like to practice French");
    await page.waitForTimeout(1600);
    await emitRecordingChunk(page, "late-prefix");
    await expect.poll(() => transcriptionCalls).toBe(2);
    await page.evaluate(() => window.dispatchEvent(new Event("blur")));
    await expect(page.getByTestId("transcription-draft")).toHaveCount(0);
    await expect(page.locator(".message")).toHaveCount(0);
    releasePreview();
    await page.waitForTimeout(200);
    await expect(page.getByTestId("transcription-draft")).toHaveCount(0);
    await expect(page.locator(".message")).toHaveCount(0);
    expect(replies).toEqual([]);
  } finally {
    delete process.env.BUDDY_E2E_LIVE_TRANSCRIPT;
    await closeBuddy(app, "SD-042");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-043] retrying a failed reply preserves one transcript and adds one reply", async () => {
  process.env.BUDDY_E2E_RETRY_SECOND = "1";
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await installTranscriptionHarness(page);
    const requests: string[] = [];
    page.on("request", (request) => {
      const path = new URL(request.url()).pathname;
      if (path === "/v1/transcriptions" || path === "/v1/replies") requests.push(path);
    });
    const record = async () => {
      await page.getByRole("button", { name: "Записать", exact: true }).click();
      await emitRecordingChunk(page, "recorded-audio");
      const response = page.waitForResponse((value) => value.url().endsWith("/v1/replies"));
      await page.getByRole("button", { name: "Остановить и отправить" }).click();
      await response;
    };
    await record();
    await expect(page.getByText("That sounds great!", { exact: true })).toBeVisible();
    await record();
    await expect(page.getByRole("button", { name: "Повторить", exact: true })).toBeVisible();
    const transcripts = page.getByText("I like to practice English", { exact: true });
    await expect(transcripts).toHaveCount(2);
    await expect(page.getByText("I remember your English practice.", { exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Записать", exact: true })).toBeDisabled();
    const beforeRetry = requests.length;
    await page.getByRole("button", { name: "Повторить", exact: true }).click();
    await expect(page.getByText("I remember your English practice.", { exact: true })).toHaveCount(1);
    await expect(transcripts).toHaveCount(2);
    await expect(page.getByText("That sounds great!", { exact: true })).toHaveCount(1);
    expect(requests.slice(beforeRetry)).toEqual(["/v1/replies"]);
  } finally {
    delete process.env.BUDDY_E2E_RETRY_SECOND;
    await closeBuddy(app, "SD-043");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-013][SD-014][SD-015] copies only the selected user or Buddy message", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await page.locator(".conversation").click();
    const response = page.waitForResponse(
      (value) => value.url().endsWith("/v1/replies") && value.status() === 200,
    );
    await page.keyboard.down("Space");
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toBeVisible();
    await page.waitForTimeout(150);
    await page.keyboard.up("Space");
    await response;

    const userMessage = page.locator(".message.user");
    const buddyMessage = page.locator(".message.buddy");
    const userCopy = userMessage.getByRole("button", { name: "Копировать реплику" });
    const buddyCopy = buddyMessage.getByRole("button", { name: "Копировать реплику" });
    await expect(userCopy).toBeVisible();
    await expect(buddyCopy).toBeVisible();
    const readClipboard = () => app.evaluate(({ clipboard }) => clipboard.readText());

    await userCopy.click();
    await expect(userMessage.getByText("Скопировано", { exact: true })).toBeVisible();
    expect(await readClipboard()).toBe("I like to practice English");
    await expect(buddyMessage.getByText("Скопировано", { exact: true })).toHaveCount(0);

    await buddyCopy.click();
    await expect(buddyMessage.getByText("Скопировано", { exact: true })).toBeVisible();
    expect(await readClipboard()).toBe("That sounds great!");
    await expect(userMessage.getByText("Скопировано", { exact: true })).toHaveCount(0);
  } finally {
    await closeBuddy(app, "SD-013-SD-014-SD-015");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-016][SD-017][SD-018] exports only the ordered messages of the open conversation", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    const exportButton = page.getByRole("button", { name: "Экспортировать" });
    await stubSaveDialog(app, { canceled: true });
    await expect(exportButton).toHaveCount(0);
    expect((await saveDialogState(app)).calls).toBe(0);

    await completeVoiceTurn(page);
    await page.locator('.companion-option[data-companion="bob"]').click();
    await completeVoiceTurn(page);
    await expect(exportButton).toBeVisible();

    let releaseThirdTurn: () => void = () => {};
    const thirdTurnGate = new Promise<void>((resolveGate) => { releaseThirdTurn = resolveGate; });
    await page.route("**/v1/replies", async (route) => {
      await thirdTurnGate;
      await route.continue();
    });
    await page.locator(".conversation").click();
    const thirdRequest = page.waitForRequest((request) => request.url().endsWith("/v1/replies"));
    await page.keyboard.down("Space");
    await expect(page.getByRole("button", { name: "Остановить и отправить" })).toBeVisible();
    await page.waitForTimeout(150);
    await page.keyboard.up("Space");
    await thirdRequest;
    await expect(page.getByText("Buddy готовит ответ")).toBeVisible();

    const filePath = join(scratch, "conversation.md");
    await stubSaveDialog(app, { canceled: false, filePath });
    await exportButton.click();
    await expect(page.getByText("Разговор сохранён.", { exact: true })).toBeVisible();
    await expect(exportButton).toBeEnabled();

    const dialog = await saveDialogState(app);
    expect(dialog.calls).toBe(1);
    expect(dialog.options).toMatchObject({
      filters: [{ name: "Markdown", extensions: ["md"] }],
    });
    expect((dialog.options as { defaultPath: string }).defaultPath.endsWith("/buddy-conversation.md")).toBe(true);
    const markdown = await readFile(filePath, "utf8");
    expect(markdown).toBe("# Разговор с Buddy\n\n"
      + "## Вы\n\nI like to practice English\n\n"
      + "## Алиса\n\nThat sounds great!\n\n"
      + "## Вы\n\nI like to practice English\n\n"
      + "## Боб\n\nBob is ready to talk about that.\n\n"
      + "## Вы\n\nI like to practice English\n");
    expect(markdown).not.toContain("What is your favorite way to spend a weekend?");
    expect(markdown).not.toContain("Buddy готовит ответ");
    expect(markdown).not.toContain("Разговор сохранён");
    releaseThirdTurn();
  } finally {
    await closeBuddy(app, "SD-016-SD-017-SD-018");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-020][SD-021] preserves the conversation after cancellation or a write failure", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await completeVoiceTurn(page);
    const exportButton = page.getByRole("button", { name: "Экспортировать" });
    const conversation = page.locator(".conversation");
    const originalConversation = await conversation.innerText();
    const originalNotice = await page.locator("footer small").innerText();

    const cancelledPath = join(scratch, "cancelled.md");
    await stubSaveDialog(app, { canceled: true, filePath: cancelledPath });
    await exportButton.click();
    await expect.poll(async () => (await saveDialogState(app)).calls).toBe(1);
    await expect(exportButton).toBeEnabled();
    expect(await readFile(cancelledPath, "utf8").catch(() => null)).toBeNull();
    await expect(page.locator("footer small")).toHaveText(originalNotice);
    await expect(page.getByText("Разговор сохранён.", { exact: true })).toHaveCount(0);
    expect(await conversation.innerText()).toBe(originalConversation);

    await stubSaveDialog(app, { canceled: false, filePath: scratch });
    await exportButton.click();
    await expect(page.getByText("Не удалось сохранить разговор. Попробуйте ещё раз.", { exact: true })).toBeVisible();
    await expect(page.getByText("Разговор сохранён.", { exact: true })).toHaveCount(0);
    await expect(exportButton).toBeEnabled();
    expect(await conversation.innerText()).toBe(originalConversation);
  } finally {
    await closeBuddy(app, "SD-020-SD-021");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-019] excludes the previous conversation after starting a new one", async () => {
  test.setTimeout(120_000);
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    for (let turn = 0; turn < 50; turn += 1) await completeVoiceTurn(page, turn === 49);
    await expect(page.locator(".message")).toHaveCount(100);
    await page.getByRole("button", { name: "Сложная речь" }).click();
    await page.getByRole("button", { name: "Новый разговор" }).click();
    await expect(page.locator(".message")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Экспортировать" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Сложная речь" })).toHaveAttribute("aria-pressed", "true");
    await page.getByRole("button", { name: "Простая речь" }).click();

    await completeVoiceTurn(page);
    const filePath = join(scratch, "new-conversation.md");
    await stubSaveDialog(app, { canceled: false, filePath });
    await page.getByRole("button", { name: "Экспортировать" }).click();
    await expect(page.getByText("Разговор сохранён.", { exact: true })).toBeVisible();
    const markdown = await readFile(filePath, "utf8");
    expect(markdown).toBe("# Разговор с Buddy\n\n"
      + "## Вы\n\nI like to practice English\n\n"
      + "## Алиса\n\nThat sounds great!\n");
    expect(markdown).not.toContain("I remember your English practice.");
  } finally {
    await closeBuddy(app, "SD-019");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-034][SD-035] switches to richer replies without changing the conversation history", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await completeVoiceTurn(page);
    const previousConversation = await page.locator(".conversation").innerText();
    await page.getByRole("button", { name: "Сложная речь" }).click();
    await expect.poll(() => page.locator(".conversation").innerText()).toBe(previousConversation);
    await completeVoiceTurn(page);
    await expect(page.getByText("That sounds great!", { exact: true })).toBeVisible();
    await expect(page.getByText("Regular English practice cultivates nuanced expression.", { exact: true })).toBeVisible();
    await expect(page.getByText("I like to practice English", { exact: true })).toHaveCount(2);
  } finally {
    await closeBuddy(app, "SD-034-SD-035");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-036] retries with the original speech mode after the selection changes", async () => {
  process.env.BUDDY_E2E_RETRY_SECOND = "1";
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await completeVoiceTurn(page);
    await page.locator(".conversation").click();
    await page.keyboard.down("Space");
    await expect(page.getByRole("button", { name: "Остановить и отправить" })).toBeVisible();
    await page.waitForTimeout(150);
    await page.keyboard.up("Space");
    await expect(page.getByRole("button", { name: "Повторить" })).toBeVisible();
    await page.getByRole("button", { name: "Сложная речь" }).click();
    await page.getByRole("button", { name: "Повторить" }).click();
    // The Go fake rejects the retry unless its original simple mode is preserved.
    await expect(page.getByText("I remember your English practice.", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Сложная речь" })).toHaveAttribute("aria-pressed", "true");
  } finally {
    delete process.env.BUDDY_E2E_RETRY_SECOND;
    await closeBuddy(app, "SD-036");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-047] retries with Alice after Bob becomes the current selection", async () => {
  process.env.BUDDY_E2E_RETRY_SECOND = "1";
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await completeVoiceTurn(page);
    await page.locator(".conversation").click();
    await page.keyboard.down("Space");
    await expect(page.getByRole("button", { name: "Остановить и отправить" })).toBeVisible();
    await page.waitForTimeout(150);
    await page.keyboard.up("Space");
    await expect(page.getByRole("button", { name: "Повторить", exact: true })).toBeVisible();
    await page.locator('.companion-option[data-companion="bob"]').click();
    await page.getByRole("button", { name: "Повторить", exact: true }).click();
    const retriedReply = page.locator('.message.buddy[data-companion="alice"]').last();
    await expect(retriedReply).toContainText("I remember your English practice.");
    await expect(retriedReply.locator(".label")).toHaveText("Алиса");
    await expect(retriedReply.locator(".message-avatar")).toHaveAttribute("src", "/companions/alice.svg");
    await expect(page.locator('.companion-option[data-companion="bob"]')).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator(".message.buddy")).toHaveCount(2);
  } finally {
    delete process.env.BUDDY_E2E_RETRY_SECOND;
    await closeBuddy(app, "SD-047");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-006] sends ordered history on the second voice turn", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    const requests: string[] = [];
    page.on("request", (request) => {
      if (request.url().endsWith("/v1/replies")) requests.push(request.method());
    });

    await page.locator(".conversation").click();
    const firstResponse = page.waitForResponse(
      (response) =>
        response.url().endsWith("/v1/replies") && response.status() === 200,
    );
    await page.keyboard.down("Space");
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toBeVisible();
    await page.waitForTimeout(150);
    await page.keyboard.up("Space");
    await firstResponse;
    await expect(page.getByText("That sounds great!")).toBeVisible();

    const secondResponse = page.waitForResponse(
      (response) =>
        response.url().endsWith("/v1/replies") && response.status() === 200,
    );
    await page.keyboard.down("Space");
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toBeVisible();
    await page.waitForTimeout(150);
    await page.keyboard.up("Space");
    const secondResult = await secondResponse;

    expect(requests).toHaveLength(2);
    expect(await secondResult.headerValue("x-e2e-history")).toBe(
      JSON.stringify([
        { role: "user", text: "I like to practice English" },
        { role: "buddy", text: "That sounds great!" },
      ]),
    );
    await expect(
      page.getByText("I remember your English practice."),
    ).toBeVisible();
    await expect(page.getByText("I like to practice English")).toHaveCount(2);
    const conversationText = await page.locator(".conversation").innerText();
    expect(conversationText.indexOf("I like to practice English")).toBeLessThan(
      conversationText.indexOf("That sounds great!"),
    );
    expect(conversationText.indexOf("That sounds great!")).toBeLessThan(
      conversationText.indexOf("I remember your English practice."),
    );
  } finally {
    await closeBuddy(app, "SD-006");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-003] sends a non-empty recording from the screen button", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    const turns: string[] = [];
    page.on("request", (request) => {
      if (request.url().endsWith("/v1/replies")) turns.push(request.method());
    });
    await page.getByRole("button", { name: "Записать" }).click();
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toBeVisible();
    await page.waitForTimeout(150);
    const response = page.waitForResponse(
      (value) => value.url().endsWith("/v1/replies") && value.status() === 200,
    );
    await page.getByRole("button", { name: "Остановить и отправить" }).click();
    await response;
    expect(turns).toEqual(["POST"]);
  } finally {
    await closeBuddy(app, "SD-003");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-004] rejects no-byte recording without POST", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await page.addInitScript(() => {
      class EmptyRecorder {
        state = "inactive";
        mimeType = "audio/webm";
        stream: MediaStream;
        onstop: (() => void) | null = null;
        constructor(stream: MediaStream) {
          this.stream = stream;
        }
        start() {
          this.state = "recording";
        }
        requestData() {}
        stop() {
          this.state = "inactive";
          this.onstop?.();
        }
      }
      (
        window as unknown as { MediaRecorder: typeof EmptyRecorder }
      ).MediaRecorder = EmptyRecorder;
    });
    await page.reload();
    const turns: string[] = [];
    page.on("request", (request) => {
      if (request.url().endsWith("/v1/transcriptions")) turns.push(request.method());
    });
    await page.getByRole("button", { name: "Записать" }).click();
    await page.getByRole("button", { name: "Остановить и отправить" }).click();
    await expect(
      page.getByText("Не удалось записать звук. Попробуйте ещё раз."),
    ).toBeVisible();
    expect(turns).toEqual([]);
  } finally {
    await closeBuddy(app, "SD-004");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-007] retries the same failed turn without duplicating history", async () => {
  process.env.BUDDY_E2E_FAIL_SECOND_TRANSCRIPTION = "1";
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    const statuses: number[] = [];
    page.on("response", (response) => {
      if (response.url().endsWith("/v1/transcriptions")) statuses.push(response.status());
    });
    const sendRecording = async () => {
      await page.locator(".conversation").click();
      await page.keyboard.down("Space");
      await expect(page.getByRole("button", { name: "Остановить и отправить" })).toBeVisible();
      await page.waitForTimeout(150);
      await page.keyboard.up("Space");
    };
    const transcript = page.getByText("I like to practice English", { exact: true });
    const firstReply = page.getByText("That sounds great!", { exact: true });
    await sendRecording();
    await expect(firstReply).toBeVisible();
    await sendRecording();
    const retry = page.getByRole("button", { name: "Повторить" });
    await expect(retry).toBeVisible();
    await expect(transcript).toHaveCount(1);
    await expect(firstReply).toBeVisible();
    await retry.click();
    // The Go fake only accepts the retry if the audio digest and parsed history match.
    await expect(page.getByText("I remember your English practice.", { exact: true })).toHaveCount(1);
    await expect(transcript).toHaveCount(2);
    await expect(firstReply).toHaveCount(1);
    expect(statuses).toEqual([200, 504, 200]);
  } finally {
    delete process.env.BUDDY_E2E_FAIL_SECOND_TRANSCRIPTION;
    await closeBuddy(app, "SD-007");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-008] offers a new recording for an empty transcript", async () => {
  process.env.BUDDY_E2E_EMPTY_TRANSCRIPT = "1";
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    let posts = 0;
    page.on("request", (request) => {
      if (request.url().endsWith("/v1/transcriptions")) posts += 1;
    });
    await page.getByRole("button", { name: "Записать" }).click();
    await page.waitForTimeout(150);
    await page.getByRole("button", { name: "Остановить и отправить" }).click();
    await expect(
      page.getByText("Не удалось разобрать запись. Запишите реплику заново."),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Записать заново" }),
    ).toBeVisible();
    await expect(page.locator(".message")).toHaveCount(0);
    expect(posts).toBe(1);
  } finally {
    delete process.env.BUDDY_E2E_EMPTY_TRANSCRIPT;
    await closeBuddy(app, "SD-008");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-026] lists available microphones and the current choice", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await installMicrophoneHarness(page);
    const choice = page.getByRole("combobox", { name: "Микрофон" });
    await expect(choice).toHaveValue("built-in");
    await expect(choice.getByRole("option")).toHaveText(["Встроенный микрофон", "Гарнитура"]);
    await expect(choice).toBeEnabled();
  } finally {
    await closeBuddy(app, "SD-026");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-030][SD-031] switches preview and the next recording to the selected microphone", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await installMicrophoneHarness(page);
    const choice = page.getByRole("combobox", { name: "Микрофон" });
    const meter = page.getByRole("meter", { name: "Уровень микрофона" });
    await expect(choice).toHaveValue("built-in");
    await choice.selectOption("headset");
    await expect(choice).toHaveValue("headset");
    await expect.poll(async () => Number(await meter.getAttribute("data-level"))).toBeGreaterThan(0.5);
    const response = page.waitForResponse((value) => value.url().endsWith("/v1/replies") && value.status() === 200);
    await page.getByRole("button", { name: "Записать" }).click();
    await expect(choice).toBeDisabled();
    await page.waitForTimeout(150);
    await page.getByRole("button", { name: "Остановить и отправить" }).click();
    await expect(choice).toBeDisabled();
    await response;
    await expect(choice).toBeEnabled();
    const state = await page.evaluate(() => {
      const harness = (window as unknown as { microphoneHarness: MicrophoneHarness }).microphoneHarness;
      return { requests: harness.requests, recorderDevices: harness.recorderDevices };
    });
    expect(state.recorderDevices).toEqual(["headset"]);
    expect(state.requests).toEqual(["built-in", "headset"]);
  } finally {
    await closeBuddy(app, "SD-030-SD-031");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("latest microphone choice wins an asynchronous switch race", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await installMicrophoneHarness(page);
    const choice = page.getByRole("combobox", { name: "Микрофон" });
    await expect(choice).toHaveValue("built-in");
    await page.evaluate(() => {
      (window as unknown as { microphoneHarness: MicrophoneHarness }).microphoneHarness.delays.headset = 200;
    });
    await choice.selectOption("headset");
    await choice.selectOption("built-in");
    await expect(choice).toHaveValue("built-in");
    await expect.poll(() => page.evaluate(() => (window as unknown as { microphoneHarness: MicrophoneHarness }).microphoneHarness.requests.length)).toBe(3);
    await page.waitForTimeout(250);
    await expect(choice).toHaveValue("built-in");
    const stopped = await page.evaluate(() => {
      const streams = (window as unknown as { microphoneHarness: MicrophoneHarness }).microphoneHarness.streams;
      return streams.headset.every((stream) => stream.getTracks().every((track) => track.readyState === "ended"));
    });
    expect(stopped).toBe(true);
  } finally {
    await closeBuddy(app, "microphone-switch-race");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-027] refreshes microphones when devices change", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await installMicrophoneHarness(page);
    const choice = page.getByRole("combobox", { name: "Микрофон" });
    await expect(choice.getByRole("option")).toHaveCount(2);
    await page.evaluate(() => {
      const harness = (window as unknown as { microphoneHarness: MicrophoneHarness }).microphoneHarness;
      harness.devices.push({ deviceId: "usb", label: "USB-микрофон", amplitude: 0.1 });
      harness.emitDeviceChange();
    });
    await expect(choice.getByRole("option")).toHaveCount(3);
    await expect(choice.getByRole("option", { name: "USB-микрофон" })).toBeAttached();
    await page.evaluate(() => {
      const harness = (window as unknown as { microphoneHarness: MicrophoneHarness }).microphoneHarness;
      harness.devices = harness.devices.filter((device) => device.deviceId !== "usb");
      harness.emitDeviceChange();
    });
    await expect(choice.getByRole("option")).toHaveCount(2);
  } finally {
    await closeBuddy(app, "SD-027");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-032] disconnecting the selected microphone cancels recording without sending it", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    let posts = 0;
    page.on("request", (request) => {
      if (request.url().endsWith("/v1/replies")) posts += 1;
    });
    await installMicrophoneHarness(page);
    const choice = page.getByRole("combobox", { name: "Микрофон" });
    await choice.selectOption("headset");
    await expect(choice).toHaveValue("headset");
    await page.getByRole("button", { name: "Записать" }).click();
    await expect(page.getByRole("button", { name: "Остановить и отправить" })).toBeVisible();
    await page.evaluate(() => {
      const harness = (window as unknown as { microphoneHarness: MicrophoneHarness }).microphoneHarness;
      harness.devices = harness.devices.filter((device) => device.deviceId !== "headset");
      const track = harness.streams.headset.at(-1)?.getAudioTracks()[0];
      track?.stop();
      track?.dispatchEvent(new Event("ended"));
      harness.emitDeviceChange();
    });
    await expect(page.getByText(/микрофон отключён/i).first()).toBeVisible();
    await expect(page.getByRole("button", { name: "Записать" })).toBeVisible();
    expect(posts).toBe(0);
    const requests = await page.evaluate(() => (window as unknown as { microphoneHarness: MicrophoneHarness }).microphoneHarness.requests);
    expect(requests).toEqual(["built-in", "headset", "built-in"]);
  } finally {
    await closeBuddy(app, "SD-032");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-033] disconnecting the selected idle microphone activates a replacement", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await installMicrophoneHarness(page);
    const choice = page.getByRole("combobox", { name: "Микрофон" });
    await choice.selectOption("headset");
    await expect(choice).toHaveValue("headset");
    await page.evaluate(() => {
      const harness = (window as unknown as { microphoneHarness: MicrophoneHarness }).microphoneHarness;
      harness.devices = harness.devices.filter((device) => device.deviceId !== "headset");
      const track = harness.streams.headset.at(-1)?.getAudioTracks()[0];
      track?.stop();
      track?.dispatchEvent(new Event("ended"));
      harness.emitDeviceChange();
    });
    await expect(choice).toHaveValue("built-in");
    await expect(page.getByText("Микрофон отключён. Выбрано доступное устройство.")).toBeVisible();
    await expect(page.getByRole("meter", { name: "Уровень микрофона" })).toHaveAttribute("data-active", "true");
    const requests = await page.evaluate(() => (window as unknown as { microphoneHarness: MicrophoneHarness }).microphoneHarness.requests);
    expect(requests).toEqual(["built-in", "headset", "built-in"]);
  } finally {
    await closeBuddy(app, "SD-033");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("recording continues when the audio meter is unavailable", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await page.addInitScript(() => {
      (window as unknown as { AudioContext: typeof AudioContext }).AudioContext = class {
        constructor() { throw new Error("Web Audio unavailable"); }
      } as unknown as typeof AudioContext;
    });
    await page.reload();
    await expect(page.getByText("Индикатор микрофона недоступен, но запись продолжится.")).toBeVisible();
    await page.getByRole("button", { name: "Записать" }).click();
    await page.waitForTimeout(150);
    const response = page.waitForResponse((value) => value.url().endsWith("/v1/replies") && value.status() === 200);
    await page.getByRole("button", { name: "Остановить и отправить" }).click();
    await response;
    await expect(page.locator(".microphone-meter canvas")).toHaveAttribute("data-active", "false");
  } finally {
    await closeBuddy(app, "meter-unavailable");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-028] preview shows microphone signal without sending audio", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    let posts = 0;
    page.on("request", (request) => {
      if (request.url().endsWith("/v1/transcriptions") || request.url().endsWith("/v1/replies")) posts += 1;
    });
    await installControlledMeter(page);
    const meter = page.getByRole("meter", { name: "Уровень микрофона" });
    await expect(meter).toHaveAttribute("data-active", "true");
    await expect.poll(async () => Number(await meter.getAttribute("data-level"))).toBeGreaterThan(0.5);
    expect(posts).toBe(0);
  } finally {
    await closeBuddy(app, "SD-028");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-022][SD-024][SD-029] live meter follows speech, silence, and continues after recording", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await installControlledMeter(page);
    const meter = page.getByRole("meter", { name: "Уровень микрофона" });
    await page.getByRole("button", { name: "Записать" }).click();
    await expect(meter).toHaveAttribute("data-active", "true");
    await expect.poll(async () => Number(await meter.getAttribute("data-level"))).toBeGreaterThan(0.5);
    await expect.poll(async () => Number(await meter.getAttribute("data-glow"))).toBeGreaterThan(0.2);
    await expect.poll(async () => Number(await meter.getAttribute("data-trail"))).toBeGreaterThan(0);

    await setMeterAmplitude(page, 0);
    await expect(meter).toHaveAttribute("data-level", "0.0000");
    await expect(meter).toHaveAttribute("data-glow", "0.0000");
    await expect(meter).toHaveAttribute("data-trail", "0");
    await expect(page.getByRole("button", { name: "Остановить и отправить" })).toBeVisible();

    await setMeterAmplitude(page, 0.2);
    await expect.poll(async () => Number(await meter.getAttribute("data-level"))).toBeGreaterThan(0.5);
    await page.getByRole("button", { name: "Остановить и отправить" }).click();
    await expect(meter).toHaveAttribute("data-active", "true");
    await expect.poll(async () => Number(await meter.getAttribute("data-level"))).toBeGreaterThan(0.5);
    const previewFrames = await page.evaluate(() => (window as typeof window & { meterFrames?: number }).meterFrames);
    await page.waitForTimeout(100);
    expect(await page.evaluate(() => (window as typeof window & { meterFrames?: number }).meterFrames)).toBeGreaterThan(previewFrames ?? 0);

    await page.emulateMedia({ reducedMotion: "reduce" });
    await setMeterAmplitude(page, 0.2);
    await page.getByRole("button", { name: "Записать" }).click();
    await expect(meter).toHaveAttribute("data-active", "true");
    await expect.poll(async () => Number(await meter.getAttribute("data-level"))).toBeGreaterThan(0.5);
    await page.evaluate(() => window.dispatchEvent(new Event("blur")));
    await expect(page.getByText("Запись отменена: окно Buddy больше не активно.")).toBeVisible();
    await expect(meter).toHaveAttribute("data-active", "true");
    await expect.poll(async () => Number(await meter.getAttribute("data-level"))).toBeGreaterThan(0.5);

    await page.setViewportSize({ width: 480, height: 720 });
    const bounds = await meter.boundingBox();
    expect(bounds?.width).toBeGreaterThan(300);
  } finally {
    await closeBuddy(app, "SD-022-SD-024-SD-029");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-023] loud speech produces a higher meter level than a whisper", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await installControlledMeter(page);
    const meter = page.getByRole("meter", { name: "Уровень микрофона" });
    const recordAt = async (amplitude: number) => {
      await setMeterAmplitude(page, amplitude);
      await page.getByRole("button", { name: "Записать" }).click();
      await expect(meter).toHaveAttribute("data-active", "true");
      await page.waitForTimeout(150);
      const level = Number(await meter.getAttribute("data-level"));
      const response = page.waitForResponse((value) => value.url().endsWith("/v1/replies") && value.status() === 200);
      await page.getByRole("button", { name: "Остановить и отправить" }).click();
      await response;
      await expect(page.getByRole("button", { name: "Записать" })).toBeEnabled();
      return level;
    };
    const whisper = await recordAt(0.005);
    const loud = await recordAt(0.5);
    expect(loud).toBeGreaterThan(whisper + 0.5);
  } finally {
    await closeBuddy(app, "SD-023");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("no available microphone leaves the meter silent and prevents recording", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    let posts = 0;
    page.on("request", (request) => {
      if (request.url().endsWith("/v1/replies")) posts += 1;
    });
    await installMicrophoneHarness(page);
    await expect(page.getByRole("combobox", { name: "Микрофон" })).toHaveValue("built-in");
    await page.evaluate(() => {
      const harness = (window as unknown as { microphoneHarness: MicrophoneHarness }).microphoneHarness;
      harness.devices = [];
      harness.failures["built-in"] = true;
      const track = harness.streams["built-in"].at(-1)?.getAudioTracks()[0];
      track?.stop();
      track?.dispatchEvent(new Event("ended"));
      harness.emitDeviceChange();
    });
    await expect(page.getByText("Выбранный микрофон отключён, и доступной замены не найдено.")).toBeVisible();
    await expect(page.getByRole("combobox", { name: "Микрофон" })).toBeDisabled();
    const meter = page.locator(".microphone-meter canvas");
    await expect(meter).toHaveAttribute("data-active", "false");
    await expect(meter).toHaveAttribute("data-level", "0.0000");
    await page.getByRole("button", { name: "Записать" }).click();
    await expect(page.getByRole("button", { name: "Записать" })).toBeVisible();
    expect(posts).toBe(0);
  } finally {
    await closeBuddy(app, "no-microphone");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("denial and early keyup leave recording inactive", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "mediaDevices", {
        value: {
          getUserMedia: async () => {
            throw new DOMException("denied", "NotAllowedError");
          },
          enumerateDevices: async () => [],
          addEventListener: () => undefined,
          removeEventListener: () => undefined,
        },
      });
    });
    await page.reload();
    await page.getByRole("button", { name: "Записать" }).click();
    await expect(page.getByText(/Разрешите Buddy доступ/)).toBeVisible();
    await expect(page.locator(".microphone-meter canvas")).toHaveAttribute("data-active", "false");
    await page.keyboard.down("Space");
    await page.keyboard.up("Space");
    await expect(page.getByRole("button", { name: "Записать" })).toBeVisible();
  } finally {
    if (app) await app.close();
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});
