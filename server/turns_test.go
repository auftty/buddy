package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"net/textproto"
	"strings"
	"testing"
)

type fakeAI struct {
	audio             []byte
	history           []DialogueMessage
	speechMode        SpeechMode
	companion         CompanionID
	transcript, reply string
	calls             []string
	err               error
}

func (f *fakeAI) Transcribe(_ context.Context, audio []byte) (string, error) {
	f.calls = append(f.calls, "transcribe")
	f.audio = append([]byte(nil), audio...)
	return f.transcript, f.err
}
func (f *fakeAI) Reply(_ context.Context, history []DialogueMessage, transcript string, speechMode SpeechMode, companion CompanionID) (string, error) {
	f.calls = append(f.calls, "reply")
	f.history = append([]DialogueMessage(nil), history...)
	f.speechMode = speechMode
	f.companion = companion
	if f.err != nil {
		return "", f.err
	}
	if transcript != strings.TrimSpace(f.transcript) {
		return "", errors.New("wrong transcript")
	}
	return f.reply, nil
}

func textHeader(name, filename, contentType string) textproto.MIMEHeader {
	h := make(textproto.MIMEHeader)
	h.Set("Content-Disposition", "form-data; name=\""+name+"\"; filename=\""+filename+"\"")
	h.Set("Content-Type", contentType)
	return h
}

func transcriptionRequest(t *testing.T, audio []byte) *http.Request {
	t.Helper()
	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	part, err := writer.CreatePart(textHeader("audio", "turn.webm", "audio/webm"))
	if err != nil {
		t.Fatal(err)
	}
	part.Write(audio)
	writer.Close()
	req := httptest.NewRequest(http.MethodPost, "/v1/transcriptions", &body)
	req.Header.Set("Content-Type", writer.FormDataContentType())
	return req
}

func replyRequest(body string) *http.Request {
	req := httptest.NewRequest(http.MethodPost, "/v1/replies", strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	return req
}

func TestTranscriptionSuccess(t *testing.T) {
	fake := &fakeAI{transcript: " hello ", reply: "unused"}
	rr := httptest.NewRecorder()
	newTranscriptionHandler(fake).ServeHTTP(rr, transcriptionRequest(t, []byte("audio-prefix")))
	if rr.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
	}
	var got map[string]string
	if err := json.Unmarshal(rr.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if got["transcript"] != "hello" || len(got) != 1 || string(fake.audio) != "audio-prefix" || len(fake.calls) != 1 || fake.calls[0] != "transcribe" {
		t.Fatalf("response=%v fake=%+v", got, fake)
	}
}

func TestTranscriptionRejectsEmptyAndInvalidAudio(t *testing.T) {
	for _, tc := range []struct {
		name, code string
		transcript string
		err        error
		status     int
	}{
		{name: "empty transcript", code: "empty_transcript", transcript: "  ", status: http.StatusUnprocessableEntity},
		{name: "invalid audio", code: "unsupported_audio", err: errInvalidAudio, status: http.StatusUnsupportedMediaType},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fake := &fakeAI{transcript: tc.transcript, reply: "unused", err: tc.err}
			rr := httptest.NewRecorder()
			newTranscriptionHandler(fake).ServeHTTP(rr, transcriptionRequest(t, []byte("audio")))
			var got map[string]string
			json.Unmarshal(rr.Body.Bytes(), &got)
			if rr.Code != tc.status || got["code"] != tc.code || len(fake.calls) != 1 || fake.calls[0] != "transcribe" {
				t.Fatalf("status=%d body=%s calls=%v", rr.Code, rr.Body.String(), fake.calls)
			}
		})
	}
}

func TestTranscriptionRejectsBeforeAI(t *testing.T) {
	for _, tc := range []struct {
		name, code string
		audio      []byte
		status     int
	}{
		{name: "missing audio", code: "invalid_request", status: http.StatusBadRequest},
		{name: "audio limit", code: "audio_too_large", audio: bytes.Repeat([]byte("x"), maxTurnAudio+1), status: http.StatusRequestEntityTooLarge},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fake := &fakeAI{transcript: "x"}
			rr := httptest.NewRecorder()
			newTranscriptionHandler(fake).ServeHTTP(rr, transcriptionRequest(t, tc.audio))
			var got map[string]string
			json.Unmarshal(rr.Body.Bytes(), &got)
			if rr.Code != tc.status || got["code"] != tc.code || len(fake.calls) != 0 {
				t.Fatalf("status=%d body=%s calls=%v", rr.Code, rr.Body.String(), fake.calls)
			}
		})
	}
}

func TestTranscriptionRejectsMalformedRequestBeforeAI(t *testing.T) {
	fake := &fakeAI{transcript: "unused"}
	req := httptest.NewRequest(http.MethodPost, "/v1/transcriptions", strings.NewReader("not multipart"))
	req.Header.Set("Content-Type", "text/plain")
	rr := httptest.NewRecorder()
	newTranscriptionHandler(fake).ServeHTTP(rr, req)
	if rr.Code != http.StatusBadRequest || len(fake.calls) != 0 {
		t.Fatalf("status=%d calls=%v", rr.Code, fake.calls)
	}
}

func TestReplySuccessIsolationAndHistory(t *testing.T) {
	for _, companion := range []CompanionID{CompanionAlice, CompanionBob} {
		t.Run(string(companion), func(t *testing.T) {
			fake := &fakeAI{transcript: "Thank you", reply: " You're welcome! "}
			rr := httptest.NewRecorder()
			body := fmt.Sprintf(`{"history":[{"role":"user","text":"Earlier"},{"role":"buddy","text":"Tell me more"}],"transcript":" Thank you ","speech_mode":"advanced","companion":%q}`, companion)
			newReplyHandler(fake).ServeHTTP(rr, replyRequest(body))
			if rr.Code != http.StatusOK {
				t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
			}
			var got map[string]string
			json.Unmarshal(rr.Body.Bytes(), &got)
			if got["reply"] != "You're welcome!" || len(got) != 1 || len(fake.calls) != 1 || fake.calls[0] != "reply" || fake.speechMode != SpeechModeAdvanced || fake.companion != companion || len(fake.history) != 2 {
				t.Fatalf("response=%v fake=%+v", got, fake)
			}
		})
	}
}

func TestReplyRejectsInvalidInputBeforeAI(t *testing.T) {
	for _, tc := range []struct {
		name, body string
	}{
		{name: "malformed", body: `{`},
		{name: "bad history", body: `{"history":[{"role":"buddy","text":"Out of order"}],"transcript":"Hello","speech_mode":"simple","companion":"alice"}`},
		{name: "empty transcript", body: `{"history":[],"transcript":"  ","speech_mode":"simple","companion":"alice"}`},
		{name: "bad mode", body: `{"history":[],"transcript":"Hello","speech_mode":"formal","companion":"alice"}`},
		{name: "missing companion", body: `{"history":[],"transcript":"Hello","speech_mode":"simple"}`},
		{name: "unknown companion", body: `{"history":[],"transcript":"Hello","speech_mode":"simple","companion":"charlie"}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fake := &fakeAI{transcript: "Hello", reply: "Hi"}
			rr := httptest.NewRecorder()
			newReplyHandler(fake).ServeHTTP(rr, replyRequest(tc.body))
			if rr.Code != http.StatusBadRequest || len(fake.calls) != 0 {
				t.Fatalf("status=%d calls=%v", rr.Code, fake.calls)
			}
		})
	}
}

func TestReplyFailureDoesNotTranscribe(t *testing.T) {
	fake := &fakeAI{transcript: "Hello", err: context.DeadlineExceeded}
	rr := httptest.NewRecorder()
	newReplyHandler(fake).ServeHTTP(rr, replyRequest(`{"history":[],"transcript":"Hello","speech_mode":"simple","companion":"alice"}`))
	var got map[string]string
	json.Unmarshal(rr.Body.Bytes(), &got)
	if rr.Code != http.StatusGatewayTimeout || got["code"] != "timeout" || len(fake.calls) != 1 || fake.calls[0] != "reply" {
		t.Fatalf("status=%d body=%s calls=%v", rr.Code, rr.Body.String(), fake.calls)
	}
}
