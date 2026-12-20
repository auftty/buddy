//go:build e2e

package main

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"os"
	"slices"
	"sync"
)

type e2eFakeAI struct {
	lastHistory             []DialogueMessage
	mu                      sync.Mutex
	retryReply              bool
	failSecondTranscription bool
	liveTranscript          bool
	transcriptionCalls      int
	replyCalls              int
	failedAudio             [sha256.Size]byte
	failedHistory           []DialogueMessage
	failedMode              SpeechMode
	failedCompanion         CompanionID
	empty                   bool
}

func (ai *e2eFakeAI) Transcribe(_ context.Context, audio []byte) (string, error) {
	ai.mu.Lock()
	defer ai.mu.Unlock()
	ai.transcriptionCalls++
	if len(audio) == 0 {
		return "", errors.New("missing recording")
	}
	if ai.failSecondTranscription {
		switch ai.transcriptionCalls {
		case 2:
			ai.failedAudio = sha256.Sum256(audio)
			return "", context.DeadlineExceeded
		case 3:
			if sha256.Sum256(audio) != ai.failedAudio {
				return "", errors.New("recording changed on retry")
			}
		}
	}
	if ai.empty {
		return "", nil
	}
	if ai.liveTranscript {
		switch ai.transcriptionCalls {
		case 1:
			return "I like to practice French", nil
		case 2:
			return "I like to practice English", nil
		default:
			return "I like to practice English every day", nil
		}
	}
	return "I like to practice English", nil
}

func (ai *e2eFakeAI) Reply(_ context.Context, history []DialogueMessage, _ string, speechMode SpeechMode, companion CompanionID) (string, error) {
	ai.mu.Lock()
	defer ai.mu.Unlock()
	ai.replyCalls++
	if ai.retryReply {
		switch ai.replyCalls {
		case 2:
			ai.failedHistory = slices.Clone(history)
			ai.failedMode = speechMode
			ai.failedCompanion = companion
			return "", context.DeadlineExceeded
		case 3:
			if !slices.Equal(ai.failedHistory, history) {
				return "", errors.New("history changed on retry")
			}
			if ai.failedMode != speechMode {
				return "", errors.New("speech mode changed on retry")
			}
			if ai.failedCompanion != companion {
				return "", errors.New("companion changed on retry")
			}
		}
	}
	ai.lastHistory = append([]DialogueMessage(nil), history...)
	if companion == CompanionBob {
		if speechMode == SpeechModeAdvanced {
			return "Bob offers a nuanced perspective on your practice.", nil
		}
		return "Bob is ready to talk about that.", nil
	}
	if speechMode == SpeechModeAdvanced {
		return "Regular English practice cultivates nuanced expression.", nil
	}
	if len(history) == 2 &&
		history[0].Role == "user" && history[0].Text == "I like to practice English" &&
		history[1].Role == "buddy" && history[1].Text == "That sounds great!" {
		return "I remember your English practice.", nil
	}
	return "That sounds great!", nil
}

func (ai *e2eFakeAI) turnHistory() string {
	ai.mu.Lock()
	defer ai.mu.Unlock()
	data, _ := json.Marshal(ai.lastHistory)
	return string(data)
}

func e2eAI() TurnAI {
	return &e2eFakeAI{
		retryReply:              os.Getenv("BUDDY_E2E_RETRY_SECOND") == "1",
		failSecondTranscription: os.Getenv("BUDDY_E2E_FAIL_SECOND_TRANSCRIPTION") == "1",
		liveTranscript:          os.Getenv("BUDDY_E2E_LIVE_TRANSCRIPT") == "1",
		empty:                   os.Getenv("BUDDY_E2E_EMPTY_TRANSCRIPT") == "1",
	}
}
