package plugin

import (
	"bytes"
	"encoding/json"
	"unicode/utf8"
)

// Rough sizes for estimates, used until (or when) the provider doesn't report usage.
const (
	charsPerToken  = 4
	tokensPerImage = 1000
	// maxEventBytes caps one buffered stream event.
	maxEventBytes = 1 << 20
)

// price is a model's price in dollars per token.
type price struct {
	prompt, completion float64
	// known tells a free model from one whose price nobody said.
	known bool
}

// streamMeter reads the usage from a provider's stream while it is relayed.
type streamMeter struct {
	line     []byte
	skip     bool
	chars    int
	reported bool
	prompt   int64
	output   int64
	cost     *float64
}

func (m *streamMeter) Write(b []byte) {
	for len(b) > 0 {
		i := bytes.IndexByte(b, '\n')
		if i < 0 {
			if len(m.line)+len(b) > maxEventBytes {
				m.line, m.skip = nil, true
			} else if !m.skip {
				m.line = append(m.line, b...)
			}
			return
		}
		if !m.skip {
			m.event(append(m.line, b[:i]...))
		}
		m.line, m.skip = m.line[:0], false
		b = b[i+1:]
	}
}

func (m *streamMeter) event(line []byte) {
	data, ok := bytes.CutPrefix(bytes.TrimSpace(line), []byte("data:"))
	if !ok {
		return
	}
	var e struct {
		Choices []struct {
			Delta struct {
				Content          string `json:"content"`
				Reasoning        string `json:"reasoning"`
				ReasoningContent string `json:"reasoning_content"`
				ToolCalls        []struct {
					Function struct {
						Name      string `json:"name"`
						Arguments string `json:"arguments"`
					} `json:"function"`
				} `json:"tool_calls"`
			} `json:"delta"`
		} `json:"choices"`
		Usage *struct {
			PromptTokens     int64    `json:"prompt_tokens"`
			CompletionTokens int64    `json:"completion_tokens"`
			Cost             *float64 `json:"cost"`
			IsBYOK           bool     `json:"is_byok"`
			CostDetails      struct {
				Upstream *float64 `json:"upstream_inference_cost"`
			} `json:"cost_details"`
		} `json:"usage"`
	}
	if json.Unmarshal(bytes.TrimSpace(data), &e) != nil {
		return
	}
	for _, c := range e.Choices {
		d := c.Delta
		m.chars += utf8.RuneCountInString(d.Content) + utf8.RuneCountInString(d.Reasoning) + utf8.RuneCountInString(d.ReasoningContent)
		for _, t := range d.ToolCalls {
			m.chars += len(t.Function.Name) + len(t.Function.Arguments)
		}
	}
	if u := e.Usage; u != nil {
		// Some servers send running totals; the last one counts.
		m.reported, m.prompt, m.output = true, u.PromptTokens, u.CompletionTokens
		if u.Cost != nil {
			cost := *u.Cost
			if u.IsBYOK && u.CostDetails.Upstream != nil {
				// OpenRouter with the organization's own provider key: cost is only its fee.
				cost += *u.CostDetails.Upstream
			}
			m.cost = &cost
		}
	}
}

// usage returns what the request used. Without the provider's numbers (the
// user stopped the answer, or the server doesn't send them) it's an estimate.
func (m *streamMeter) usage(estimate Usage, p price) Usage {
	prompt, output := m.prompt, m.output
	if !m.reported {
		prompt, output = estimate.Tokens, int64(m.chars/charsPerToken)
	}
	out := Usage{Tokens: prompt + output, Requests: 1}
	if m.cost != nil {
		out.Cost = *m.cost
	} else {
		out.Cost = float64(prompt)*p.prompt + float64(output)*p.completion
	}
	return out
}

// estimateRequest guesses the usage of a request's messages and tools.
func estimateRequest(req chatRequest, p price) Usage {
	chars, images := len(req.Tools), 0
	for _, raw := range req.Messages {
		var m struct {
			Content   json.RawMessage `json:"content"`
			ToolCalls json.RawMessage `json:"tool_calls"`
		}
		if json.Unmarshal(raw, &m) != nil {
			continue
		}
		chars += len(m.ToolCalls)
		var text string
		if json.Unmarshal(m.Content, &text) == nil {
			chars += utf8.RuneCountInString(text)
			continue
		}
		var parts []struct {
			Type string `json:"type"`
			Text string `json:"text"`
		}
		_ = json.Unmarshal(m.Content, &parts)
		for _, x := range parts {
			if x.Type == "text" {
				chars += utf8.RuneCountInString(x.Text)
			} else {
				images++
			}
		}
	}
	tokens := int64(chars/charsPerToken + images*tokensPerImage)
	return Usage{Tokens: tokens, Cost: float64(tokens) * p.prompt, Requests: 1}
}
