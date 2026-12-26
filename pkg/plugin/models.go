package plugin

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Context sizes when neither the admin nor the provider says otherwise.
const (
	fallbackContextLength  = 65536
	defaultContextCap      = 128000
	providerModelsCacheTTL = 6 * time.Hour
	// How long to wait before asking again after the provider didn't answer.
	providerModelsRetry = time.Minute
)

// providerModels caches the provider's model list (OpenAI-compatible
// GET /models; OpenRouter includes context_length) to fill in context sizes
// the admin didn't set.
type providerModels struct {
	// fetching is held while asking the provider, mu only to read or replace the result.
	fetching sync.Mutex
	mu       sync.Mutex
	next     time.Time
	lengths  map[string]int
	prices   map[string]price
}

// known returns what the provider said last, and whether it's time to ask again.
func (p *providerModels) known() (lengths map[string]int, prices map[string]price, due bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.lengths, p.prices, !time.Now().Before(p.next)
}

func (p *providerModels) get(ctx context.Context, client *http.Client, baseURL, apiKey string) (map[string]int, map[string]price) {
	p.fetching.Lock()
	defer p.fetching.Unlock()
	if lengths, prices, due := p.known(); !due {
		return lengths, prices
	}
	// The result is for everyone: one user closing the page must not cancel it.
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	models, err := listProviderModels(ctx, client, baseURL, apiKey)
	p.mu.Lock()
	defer p.mu.Unlock()
	if err != nil {
		// Keep what is known and ask again soon.
		p.next = time.Now().Add(providerModelsRetry)
		return p.lengths, p.prices
	}
	p.lengths, p.prices = map[string]int{}, map[string]price{}
	for _, m := range models {
		if m.ContextLength > 0 {
			p.lengths[m.ID] = m.ContextLength
		}
		if m.price != (price{}) {
			p.prices[m.ID] = m.price
		}
	}
	p.next = time.Now().Add(providerModelsCacheTTL)
	return p.lengths, p.prices
}

func (p *providerModels) contextLengths(ctx context.Context, client *http.Client, baseURL, apiKey string) map[string]int {
	lengths, _ := p.get(ctx, client, baseURL, apiKey)
	return lengths
}

// modelInfo is a model as the UI gets it: admin settings with context sizes resolved.
type modelInfo struct {
	Model
	ContextLength  int `json:"contextLength"`
	DefaultContext int `json:"defaultContext"`
}

func resolveModels(models []Model, detected map[string]int) []modelInfo {
	out := make([]modelInfo, 0, len(models))
	for _, m := range models {
		length := m.ContextLength
		if length <= 0 {
			length = detected[m.ID]
		}
		if length <= 0 {
			length = fallbackContextLength
		}
		def := m.DefaultContext
		if def <= 0 {
			def = min(length, defaultContextCap)
		}
		out = append(out, modelInfo{Model: m, ContextLength: length, DefaultContext: min(def, length)})
	}
	return out
}

// providerModel is a model the provider offers, as the configuration page shows it.
type providerModel struct {
	ID            string `json:"id"`
	Name          string `json:"name,omitempty"`
	ContextLength int    `json:"contextLength,omitempty"`
	Vision        bool   `json:"vision"`
	Reasoning     bool   `json:"reasoning"`
	// Prices in USD per million tokens (OpenRouter), empty if unknown.
	PromptPrice     string `json:"promptPrice,omitempty"`
	CompletionPrice string `json:"completionPrice,omitempty"`
	price           price
}

// listProviderModels reads the provider's model list (OpenAI-compatible GET /models,
// with OpenRouter's extra fields when present).
func listProviderModels(ctx context.Context, client *http.Client, baseURL, apiKey string) ([]providerModel, error) {
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, baseURL+"/models", nil)
	if err != nil {
		return nil, err
	}
	if apiKey != "" {
		req.Header.Set("Authorization", "Bearer "+apiKey)
	}
	res, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("GET %s/models returned %d: %s", baseURL, res.StatusCode, providerMessage(res.Body))
	}
	var body struct {
		Data []struct {
			ID            string `json:"id"`
			Name          string `json:"name"`
			ContextLength int    `json:"context_length"`
			TopProvider   struct {
				ContextLength int `json:"context_length"`
			} `json:"top_provider"`
			Architecture struct {
				InputModalities []string `json:"input_modalities"`
			} `json:"architecture"`
			SupportedParameters []string `json:"supported_parameters"`
			Pricing             struct {
				Prompt     string `json:"prompt"`
				Completion string `json:"completion"`
			} `json:"pricing"`
		} `json:"data"`
	}
	if err := json.NewDecoder(res.Body).Decode(&body); err != nil {
		return nil, fmt.Errorf("the provider's model list is not OpenAI-compatible: %w", err)
	}
	out := make([]providerModel, 0, len(body.Data))
	for _, m := range body.Data {
		n := m.ContextLength
		if n == 0 {
			n = m.TopProvider.ContextLength
		}
		out = append(out, providerModel{
			ID:              m.ID,
			Name:            m.Name,
			ContextLength:   n,
			Vision:          slices.Contains(m.Architecture.InputModalities, "image"),
			Reasoning:       slices.Contains(m.SupportedParameters, "reasoning"),
			PromptPrice:     perMillion(m.Pricing.Prompt),
			CompletionPrice: perMillion(m.Pricing.Completion),
			price:           price{prompt: dollars(m.Pricing.Prompt), completion: dollars(m.Pricing.Completion)},
		})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out, nil
}

// dollars reads a price; unknown or variable ones (-1) count as 0.
func dollars(s string) float64 {
	f, err := strconv.ParseFloat(s, 64)
	if err != nil || f < 0 {
		return 0
	}
	return f
}

// perMillion turns a per-token price ("0.00000022") into USD per million tokens ("0.22").
func perMillion(perToken string) string {
	f, err := strconv.ParseFloat(perToken, 64)
	if err != nil || f < 0 {
		return ""
	}
	// Rounded to 4 decimals, so float error doesn't show (0.21999999999999997).
	s := strconv.FormatFloat(f*1e6, 'f', 4, 64)
	return strings.TrimSuffix(strings.TrimRight(s, "0"), ".")
}

// providerMessage is the error message in a provider's error body, or the body itself.
func providerMessage(r io.Reader) string {
	b, _ := io.ReadAll(io.LimitReader(r, 16<<10))
	var e struct {
		Error struct {
			Message string `json:"message"`
		} `json:"error"`
		Message string `json:"message"`
	}
	if json.Unmarshal(b, &e) == nil {
		if e.Error.Message != "" {
			return e.Error.Message
		}
		if e.Message != "" {
			return e.Message
		}
	}
	s := strings.TrimSpace(string(b))
	if len(s) > 300 {
		s = s[:300] + "…"
	}
	return s
}
