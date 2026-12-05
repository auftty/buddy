# Buddy

Buddy — десктопное приложение для практики разговорного английского. Текущая сборка загружает интерфейс Electron с локального Go-сервиса и позволяет начать и остановить запись с микрофона. Запись отправляется через `POST /v1/turns`; для живого диалога задайте `GROQ_API_KEY`.

## Структура репозитория

- `desktop/` — Electron и интерфейс на Next.js и TypeScript.
- `server/` — Go-сервис, который раздаёт собранный интерфейс и отвечает на проверку доступности.
- `openspec/` — спецификация и план реализации.
- `e2e/` — сквозные тесты Playwright с настоящим Electron и Go.

## Требования

macOS с доступным микрофоном, Node.js 22.x и Go 1.25.x. Для живого диалога и модульных тестов Go нужен `ffmpeg` в `PATH` (на macOS — `brew install ffmpeg`, на Debian/Ubuntu — пакет `ffmpeg`). Он локально проверяет WebM на цифровую тишину до отправки записи в Groq. Сквозные тесты с заглушкой этот декодер не вызывают. Docker для запуска приложения не нужен.

## Локальный запуск

Выполните из корня проекта в первом терминале:

```sh
(cd desktop && npm ci && npm run build)
(cd server && go run . -web ../desktop/out)
```

Оставьте сервер запущенным. Во втором терминале, также из корня проекта, проверьте его доступность и откройте Buddy:

```sh
curl --fail http://127.0.0.1:8080/healthz
(cd desktop && npm start)
```

Проверка доступности должна вернуть `{"status":"ok"}`. В окне Buddy нажмите **«Записать»**, разрешите доступ к микрофону, скажите несколько слов и нажмите **«Остановить и отправить»**. Также можно зажать пробел, говорить и отпустить его: запись отправится в Go-сервис, а Buddy покажет транскрипт и ответ. После закрытия Buddy остановите Go-сервис сочетанием `Ctrl+C` в первом терминале.

Для проверки Go-сервиса выполните из корня проекта:

```sh
(cd server && go test ./...)
```

## Проверка покрытия спецификации

Статическая проверка сопоставляет все `[SD-*]` сценарии выбранной спецификации с ID в заголовках E2E-тестов. Одна команда работает до и после архивации:

```sh
(cd e2e && npm run check:spec)
```

Проверка ищет `spec.md` в основных спецификациях и открытых изменениях OpenSpec; архив не участвует. Если найдено несколько файлов, выберите нужный через `--spec`:

```sh
(cd e2e && node spec-coverage.mjs --spec ../openspec/specs/spoken-dialogue/spec.md)
```

Проверка завершается ошибкой при пропущенном или неизвестном ID, а также при дубликатах ID в спецификации или E2E-аннотациях. Изолированные проверки валидного, пропущенного, неизвестного и дублирующего случаев запускаются так:

```sh
(cd e2e && node --test spec-coverage.test.mjs)
```

## Сквозная проверка голосового хода (без ключа)

Тест запускает настоящий Electron (не Chromium-браузер), отдельный Go-сервис на `127.0.0.1:8080` и короткий PCM WAV вместо физического микрофона. Go собирается с тестовой заглушкой AI, поэтому тест не обращается в сеть или Groq и не требует ключа. Порт 8080 должен быть свободен.

Установка и запуск из корня проекта на macOS:

```sh
(cd desktop && npm ci && npm run build)
(cd e2e && npm ci && npm test)
```

Это нативный запуск macOS; Docker не нужен. На Linux с установленными Electron-зависимостями и Xvfb используйте тот же тест в виртуальном дисплее:

```sh
(cd desktop && npm ci && npm run build)
(cd e2e && npm ci && xvfb-run -a npm test)
```

Тест проверяет загрузку UI из Go, sandbox Electron, уведомление перед первой отправкой, отсутствие `/v1/turns` до отпускания пробела, ровно один POST после keyup и порядок транскрипта и ответа. Отдельные сценарии проверяют отправку кнопкой (`SD-003`), отказ от пустой записи без POST (`SD-004`), отказ в доступе к микрофону с подсказкой и отпускание пробела до получения разрешения.

## Адаптер Groq и живой диалог

Адаптер Go использует `whisper-large-v3-turbo` для WebM/Opus-файла текущей реплики и `openai/gpt-oss-20b` для текстовой истории и транскрипта. Ключ в Electron не передаётся, не читается из `.env`, не выводится в логи и не добавляется в репозиторий.

Чтобы получить ключ, войдите в [Groq Console → API Keys](https://console.groq.com/keys) и нажмите **Create API Key**. Перед запуском Go-процесса задайте его только в окружении этого процесса:

```sh
(cd server && GROQ_API_KEY='ваш-ключ' go run . -web ../desktop/out)
```

Обычный `go test ./...` и E2E не обращаются к Groq, даже если `GROQ_API_KEY` уже задан. REST-маршрут принимает multipart-поля `audio` (WebM/Opus) и `history` (JSON-массив текстовых реплик) и возвращает `transcript` и `reply`. Адаптерный smoke-прогон явно включается тегом:

```sh
(cd server && set -a && . ../.env && set +a && go test -tags groq_smoke -run TestGroqElectronWebMOpusSmoke ./...)
```

Smoke-прогон требует `server/testdata/electron-synthetic.webm`: это неизменённые байты WebM/Opus, полученные из настоящего Electron `MediaRecorder` с настройками приложения и синтетической фразой `I like to play guitar` через fake mic. Для воспроизводимого macOS-захвата сгенерируйте временный голос и PCM WAV (исходные файлы можно удалить после прогона):

```sh
say -v Samantha -o /tmp/buddy-synthetic.aiff 'I like to play guitar'
ffmpeg -y -i /tmp/buddy-synthetic.aiff -ar 48000 -ac 1 -c:a pcm_s16le /tmp/buddy-synthetic.wav
```

Затем запустите существующий Electron Playwright fake-microphone сценарий захвата, сохранив байты Blob `MediaRecorder` без перекодирования в `server/testdata/electron-synthetic.webm`; disposable script должен удалить временный профиль и процессы. Проверьте результат:

```sh
ffprobe -v error -show_entries format=format_name:stream=codec_name -of default=nw=1 server/testdata/electron-synthetic.webm
```

Ожидаются `format_name=matroska,webm` и `codec_name=opus`. Ключ для smoke загружайте безопасно в subshell из локального `.env` без вывода и без литерального ключа (не читайте и не коммитьте `.env`):

```sh
(cd server && set -a && . ../.env && set +a && go test -tags groq_smoke -run TestGroqElectronWebMOpusSmoke ./...)
```

Обычные офлайн-тесты не используют ключ и не обращаются к Groq.

Ручной REST smoke-прогон (ключ находится только в окружении Go-процесса):

```sh
(cd server && set -a && . ../.env && set +a && go run . -web ../desktop/out)
ffmpeg -y -f lavfi -i anullsrc=r=48000:cl=mono -t 4 -c:a libopus -f webm /tmp/buddy-silence.webm
curl -sS -w '\\nturn1_http=%{http_code} time=%{time_total}\\n' -o /tmp/buddy-turn1.json -F 'audio=@server/testdata/electron-synthetic.webm;type=audio/webm' -F 'history=[]' http://127.0.0.1:8080/v1/turns
history=$(node -e 'const x=require("/tmp/buddy-turn1.json"); process.stdout.write(JSON.stringify([{role:"user",text:x.transcript},{role:"buddy",text:x.reply}]))')
curl -sS -w '\\nturn2_http=%{http_code} time=%{time_total}\\n' --form 'audio=@server/testdata/electron-synthetic.webm;type=audio/webm' --form-string "history=$history" http://127.0.0.1:8080/v1/turns
curl -sS -w '\\nsilence_http=%{http_code} time=%{time_total}\\n' -F 'audio=@/tmp/buddy-silence.webm;type=audio/webm' -F 'history=[]' http://127.0.0.1:8080/v1/turns
```

Проверено 2026-12-04 в Linux Xvfb/Docker-кэше: оба хода вернули 200, транскрипт содержал `play guitar`, второй ответ продолжал диалог без разбора ошибок; задержки — 1.469 с и 0.930 с. Тихий WebM вернул 422 `empty_transcript` без ответа. `/v1/models` вернул 200; `/v1/usage` вернул 404, поэтому отдельную квоту проверяйте в [Groq Console → Limits](https://console.groq.com/settings/limits).
