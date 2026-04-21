// Package echomodel provides a test language model that responds
// with canned text. It implements the fantasy.LanguageModel interface
// and is used in development mode to test the agents UI without
// requiring external AI provider keys.
package echomodel

import (
	"context"
	"fmt"
	"strings"

	"charm.land/fantasy"
)

const (
	ProviderName = "echo"
	ModelName    = "echo-1"
)

// Model is a test language model that echoes back a canned response.
type Model struct{}

// New creates a new echo model.
func New() *Model {
	return &Model{}
}

func (*Model) Provider() string { return ProviderName }
func (*Model) Model() string    { return ModelName }

// Stream returns a streaming response that acknowledges the user's
// message with a simple text reply.
func (*Model) Stream(_ context.Context, call fantasy.Call) (fantasy.StreamResponse, error) {
	// Extract last user message for context.
	var lastUserMsg string
	for _, msg := range call.Prompt {
		if msg.Role == fantasy.MessageRoleUser {
			for _, part := range msg.Content {
				if tp, ok := fantasy.AsMessagePart[fantasy.TextPart](part); ok {
					lastUserMsg = tp.Text
				}
			}
		}
	}

	response := buildResponse(lastUserMsg)

	return func(yield func(fantasy.StreamPart) bool) {
		// Emit text start.
		if !yield(fantasy.StreamPart{
			Type: fantasy.StreamPartTypeTextStart,
		}) {
			return
		}

		// Emit text content in chunks to simulate streaming.
		chunks := splitIntoChunks(response, 20)
		for _, chunk := range chunks {
			if !yield(fantasy.StreamPart{
				Type:  fantasy.StreamPartTypeTextDelta,
				Delta: chunk,
			}) {
				return
			}
		}

		// Emit text end.
		if !yield(fantasy.StreamPart{
			Type: fantasy.StreamPartTypeTextEnd,
		}) {
			return
		}

		// Emit finish.
		yield(fantasy.StreamPart{
			Type:         fantasy.StreamPartTypeFinish,
			FinishReason: fantasy.FinishReasonStop,
			Usage: fantasy.Usage{
				InputTokens:  int64(len(lastUserMsg)),
				OutputTokens: int64(len(response)),
				TotalTokens:  int64(len(lastUserMsg) + len(response)),
			},
		})
	}, nil
}

// Generate returns a non-streaming response.
func (*Model) Generate(_ context.Context, call fantasy.Call) (*fantasy.Response, error) {
	var lastUserMsg string
	for _, msg := range call.Prompt {
		if msg.Role == fantasy.MessageRoleUser {
			for _, part := range msg.Content {
				if tp, ok := fantasy.AsMessagePart[fantasy.TextPart](part); ok {
					lastUserMsg = tp.Text
				}
			}
		}
	}

	response := buildResponse(lastUserMsg)
	return &fantasy.Response{
		Content: fantasy.ResponseContent{
			fantasy.TextContent{Text: response},
		},
		FinishReason: fantasy.FinishReasonStop,
		Usage: fantasy.Usage{
			InputTokens:  int64(len(lastUserMsg)),
			OutputTokens: int64(len(response)),
			TotalTokens:  int64(len(lastUserMsg) + len(response)),
		},
	}, nil
}

// GenerateObject is not supported by the echo model.
func (*Model) GenerateObject(_ context.Context, _ fantasy.ObjectCall) (*fantasy.ObjectResponse, error) {
	return &fantasy.ObjectResponse{
		Object:       "{}",
		FinishReason: fantasy.FinishReasonStop,
	}, nil
}

// StreamObject is not supported by the echo model.
func (*Model) StreamObject(_ context.Context, _ fantasy.ObjectCall) (fantasy.ObjectStreamResponse, error) {
	return func(yield func(fantasy.ObjectStreamPart) bool) {
		yield(fantasy.ObjectStreamPart{
			Type:         fantasy.ObjectStreamPartTypeFinish,
			FinishReason: fantasy.FinishReasonStop,
		})
	}, nil
}

func buildResponse(userMsg string) string {
	if userMsg == "" {
		return "Hello! I'm the **Echo test provider**. I'm a simple bot " +
			"for testing the Coder agents UI. I'll acknowledge your " +
			"messages but I can't perform real actions.\n\nTry sending " +
			"me a message!"
	}
	return fmt.Sprintf(
		"I received your message. Here's what you said:\n\n> %s\n\n"+
			"I'm the **Echo test provider** — a built-in mock for "+
			"development. I confirm receipt of all messages but don't "+
			"perform real AI actions.\n\nThe agents UI plugin system is "+
			"working if you can see plugin tabs in the right panel!",
		truncate(userMsg, 200),
	)
}

func truncate(s string, maxLen int) string {
	if len(s) <= maxLen {
		return s
	}
	return s[:maxLen] + "..."
}

func splitIntoChunks(s string, chunkSize int) []string {
	var chunks []string
	words := strings.Fields(s)
	var current strings.Builder
	for _, word := range words {
		if current.Len() > 0 && current.Len()+1+len(word) > chunkSize {
			chunks = append(chunks, current.String())
			current.Reset()
		}
		if current.Len() > 0 {
			_, _ = current.WriteRune(' ')
		}
		_, _ = current.WriteString(word)
	}
	if current.Len() > 0 {
		chunks = append(chunks, current.String())
	}
	return chunks
}
