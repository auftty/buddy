package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"mime/multipart"
	"net/http"
	"strings"
)

const (
	maxTurnBody    = 8 << 20
	maxTurnAudio   = 5 << 20
	maxHistoryText = 16 << 10
	maxHistoryMsgs = 100
	maxTranscript  = 16 << 10
)

type SpeechMode string
type CompanionID string

const (
	SpeechModeSimple   SpeechMode  = "simple"
	SpeechModeAdvanced SpeechMode  = "advanced"
	CompanionAlice     CompanionID = "alice"
	CompanionBob       CompanionID = "bob"
)

type TurnAI interface {
	Transcribe(context.Context, []byte) (string, error)
	Reply(context.Context, []DialogueMessage, string, SpeechMode, CompanionID) (string, error)
}

type turnHistoryObserver interface {
	turnHistory() string
}

type turnError struct {
	code   string
	status int
}

func (e turnError) Error() string { return e.code }

func newTranscriptionHandler(ai TurnAI) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		audio, err := parseTranscription(r)
		if err != nil {
			writeTurnError(w, err)
			return
		}
		if ai == nil {
			writeTurnError(w, turnError{"upstream_error", http.StatusBadGateway})
			return
		}
		transcript, err := ai.Transcribe(r.Context(), audio)
		if err != nil {
			writeTurnError(w, mapAIError(err))
			return
		}
		transcript = strings.TrimSpace(transcript)
		if transcript == "" {
			writeTurnError(w, turnError{"empty_transcript", http.StatusUnprocessableEntity})
			return
		}
		if len(transcript) > maxTranscript {
			writeTurnError(w, turnError{"invalid_transcript", http.StatusUnprocessableEntity})
			return
		}
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(struct {
			Transcript string `json:"transcript"`
		}{transcript})
	})
}

func newReplyHandler(ai TurnAI) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		history, transcript, speechMode, companion, err := parseReply(r)
		if err != nil {
			writeTurnError(w, err)
			return
		}
		if ai == nil {
			writeTurnError(w, turnError{"upstream_error", http.StatusBadGateway})
			return
		}
		reply, err := ai.Reply(r.Context(), history, transcript, speechMode, companion)
		if err != nil {
			writeTurnError(w, mapAIError(err))
			return
		}
		if observer, ok := ai.(turnHistoryObserver); ok {
			w.Header().Set("X-E2E-History", observer.turnHistory())
		}
		reply = strings.TrimSpace(reply)
		if reply == "" {
			writeTurnError(w, turnError{"upstream_error", http.StatusBadGateway})
			return
		}
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(struct {
			Reply string `json:"reply"`
		}{reply})
	})
}

func parseReply(r *http.Request) ([]DialogueMessage, string, SpeechMode, CompanionID, error) {
	mediaType, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || mediaType != "application/json" {
		return nil, "", "", "", turnError{"invalid_request", http.StatusBadRequest}
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, maxTurnBody+1))
	if err != nil || len(body) > maxTurnBody {
		return nil, "", "", "", turnError{"invalid_request", http.StatusBadRequest}
	}
	var input struct {
		History    []DialogueMessage `json:"history"`
		Transcript string            `json:"transcript"`
		SpeechMode SpeechMode        `json:"speech_mode"`
		Companion  CompanionID       `json:"companion"`
	}
	if json.Unmarshal(body, &input) != nil {
		return nil, "", "", "", turnError{"invalid_request", http.StatusBadRequest}
	}
	input.Transcript = strings.TrimSpace(input.Transcript)
	if !validHistory(input.History) || input.Transcript == "" || len(input.Transcript) > maxTranscript || input.SpeechMode != SpeechModeSimple && input.SpeechMode != SpeechModeAdvanced || input.Companion != CompanionAlice && input.Companion != CompanionBob {
		return nil, "", "", "", turnError{"invalid_request", http.StatusBadRequest}
	}
	return input.History, input.Transcript, input.SpeechMode, input.Companion, nil
}

func parseTranscription(r *http.Request) ([]byte, error) {
	mediaType, params, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || mediaType != "multipart/form-data" || params["boundary"] == "" {
		return nil, turnError{"invalid_request", http.StatusBadRequest}
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, maxTurnBody+1))
	if err != nil {
		return nil, turnError{"invalid_request", http.StatusBadRequest}
	}
	if len(body) > maxTurnBody {
		return nil, turnError{"request_too_large", http.StatusRequestEntityTooLarge}
	}
	reader := multipart.NewReader(bytes.NewReader(body), params["boundary"])
	var audio []byte
	seenAudio := false
	for {
		part, err := reader.NextPart()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, turnError{"invalid_request", http.StatusBadRequest}
		}
		if part.FormName() != "audio" {
			continue
		}
		if seenAudio {
			return nil, turnError{"invalid_request", http.StatusBadRequest}
		}
		seenAudio = true
		if !supportedAudio(part) {
			return nil, turnError{"unsupported_audio", http.StatusUnsupportedMediaType}
		}
		audio, err = io.ReadAll(io.LimitReader(part, maxTurnAudio+1))
		if err != nil {
			return nil, turnError{"invalid_request", http.StatusBadRequest}
		}
		if len(audio) > maxTurnAudio {
			return nil, turnError{"audio_too_large", http.StatusRequestEntityTooLarge}
		}
	}
	if !seenAudio || len(audio) == 0 {
		return nil, turnError{"invalid_request", http.StatusBadRequest}
	}
	return audio, nil
}

func supportedAudio(part *multipart.Part) bool {
	mediaType, _, err := mime.ParseMediaType(part.Header.Get("Content-Type"))
	filename := strings.ToLower(part.FileName())
	return err == nil && (mediaType == "audio/webm" || mediaType == "audio/webm;codecs=opus") && strings.HasSuffix(filename, ".webm")
}

func validHistory(history []DialogueMessage) bool {
	if len(history) > maxHistoryMsgs {
		return false
	}
	for i, message := range history {
		if message.Role != "user" && message.Role != "buddy" || strings.TrimSpace(message.Text) == "" || len(message.Text) > maxHistoryText {
			return false
		}
		if message.Role != []string{"user", "buddy"}[i%2] {
			return false
		}
	}
	return true
}

func mapAIError(err error) turnError {
	switch {
	case errors.Is(err, errInvalidAudio):
		return turnError{"unsupported_audio", http.StatusUnsupportedMediaType}
	case errors.Is(err, ErrGroqRateLimit):
		return turnError{"rate_limited", http.StatusTooManyRequests}
	case errors.Is(err, context.DeadlineExceeded):
		return turnError{"timeout", http.StatusGatewayTimeout}
	default:
		return turnError{"upstream_error", http.StatusBadGateway}
	}
}

func writeTurnError(w http.ResponseWriter, cause error) {
	err, ok := cause.(turnError)
	if !ok {
		err = turnError{"invalid_request", http.StatusBadRequest}
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(err.status)
	json.NewEncoder(w).Encode(struct {
		Code string `json:"code"`
	}{err.code})
}
