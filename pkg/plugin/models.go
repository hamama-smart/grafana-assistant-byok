package plugin

import (
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net/http"
	"regexp"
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

// modelList is what the provider offers.
type modelList struct {
	all  []providerModel
	byID map[string]providerModel
}

// providerModels caches the provider's model list (OpenAI-compatible GET
// /models; OpenRouter adds context sizes, prices and abilities).
type providerModels struct {
	// fetching is held while asking the provider, mu only to read or replace the result.
	fetching sync.Mutex
	mu       sync.Mutex
	next     time.Time
	list     modelList
}

// known returns what the provider said last, and whether it's time to ask again.
func (p *providerModels) known() (list modelList, due bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.list, !time.Now().Before(p.next)
}

func (p *providerModels) get(ctx context.Context, client *http.Client, baseURL, apiKey string) modelList {
	p.fetching.Lock()
	defer p.fetching.Unlock()
	if list, due := p.known(); !due {
		return list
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
		return p.list
	}
	p.list = modelList{all: models, byID: make(map[string]providerModel, len(models))}
	for _, m := range models {
		p.list.byID[m.ID] = m
	}
	p.next = time.Now().Add(providerModelsCacheTTL)
	return p.list
}

// modelInfo is a model as the UI gets it, with context sizes and price resolved.
type modelInfo struct {
	Model
	ContextLength  int `json:"contextLength"`
	DefaultContext int `json:"defaultContext"`
	// Dollars per million tokens; absent when unknown.
	PromptPrice     *float64 `json:"promptPrice,omitempty"`
	CompletionPrice *float64 `json:"completionPrice,omitempty"`
	// Recommended models are the ones the admin listed.
	Recommended bool `json:"recommended"`
}

func (l modelList) info(m Model) modelInfo {
	length := m.ContextLength
	if length <= 0 {
		length = l.byID[m.ID].ContextLength
	}
	if length <= 0 {
		length = fallbackContextLength
	}
	def := m.DefaultContext
	if def <= 0 {
		def = min(length, defaultContextCap)
	}
	out := modelInfo{Model: m, ContextLength: length, DefaultContext: min(def, length)}
	if p := l.price(m); p.known {
		prompt, completion := roundPrice(p.prompt*1e6), roundPrice(p.completion*1e6)
		out.PromptPrice, out.CompletionPrice = &prompt, &completion
	}
	return out
}

func (l modelList) recommended(models []Model) []modelInfo {
	out := make([]modelInfo, 0, len(models))
	for _, m := range models {
		info := l.info(m)
		info.Recommended = true
		out = append(out, info)
	}
	return out
}

// price is the admin's price of a model, else the provider's.
func (l modelList) price(m Model) price {
	if m.PromptPrice != nil && m.CompletionPrice != nil {
		return price{
			prompt: *m.PromptPrice / 1e6, completion: *m.CompletionPrice / 1e6, known: true,
			cached: *cmp.Or(m.CachedPrice, m.PromptPrice) / 1e6,
		}
	}
	return l.byID[m.ID].price
}

// roundPrice hides float error (0.21999999999999997).
func roundPrice(f float64) float64 { return math.Round(f*1e4) / 1e4 }

// notForChat matches models of OpenAI-like lists that can't hold a conversation.
// Those lists have nothing but IDs.
var notForChat = regexp.MustCompile(`(?i)embed|whisper|tts|dall-e|moderation|transcribe|realtime|audio|image|sora|rerank|babbage|davinci`)

// usable reports whether the assistant can work with the model: it needs tools.
func (m providerModel) usable() bool {
	if len(m.parameters) > 0 {
		return slices.Contains(m.parameters, "tools")
	}
	return !notForChat.MatchString(m.ID)
}

func (m providerModel) model() Model {
	return Model{ID: m.ID, Label: cmp.Or(m.Name, m.ID), Reasoning: m.Reasoning, Vision: m.Vision}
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
	parameters      []string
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
		Data []json.RawMessage `json:"data"`
	}
	if err := json.NewDecoder(res.Body).Decode(&body); err != nil {
		return nil, fmt.Errorf("the provider's model list is not OpenAI-compatible: %w", err)
	}
	out := make([]providerModel, 0, len(body.Data))
	for _, raw := range body.Data {
		if m := readModel(raw); m.ID != "" {
			out = append(out, m)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out, nil
}

// readModel reads one model of the list. Only the ID is standard, so each
// other field is left out if it isn't in the usual (OpenRouter's) form.
func readModel(raw json.RawMessage) providerModel {
	var m struct {
		ID            string          `json:"id"`
		Name          json.RawMessage `json:"name"`
		ContextLength json.RawMessage `json:"context_length"`
		TopProvider   json.RawMessage `json:"top_provider"`
		Architecture  json.RawMessage `json:"architecture"`
		Parameters    json.RawMessage `json:"supported_parameters"`
		Pricing       json.RawMessage `json:"pricing"`
	}
	if json.Unmarshal(raw, &m) != nil {
		return providerModel{}
	}
	top := decode[struct {
		ContextLength int `json:"context_length"`
	}](m.TopProvider)
	architecture := decode[struct {
		InputModalities []string `json:"input_modalities"`
	}](m.Architecture)
	// Per token, as text. Servers that send numbers mean other units, so those stay unknown.
	pricing := decode[struct {
		Prompt     string `json:"prompt"`
		Completion string `json:"completion"`
		Cached     string `json:"input_cache_read"`
	}](m.Pricing)
	name := decode[string](m.Name)
	length := decode[int](m.ContextLength)
	parameters := decode[[]string](m.Parameters)
	return providerModel{
		ID:              m.ID,
		Name:            name,
		ContextLength:   cmp.Or(length, top.ContextLength),
		Vision:          slices.Contains(architecture.InputModalities, "image"),
		Reasoning:       slices.Contains(parameters, "reasoning"),
		PromptPrice:     perMillion(pricing.Prompt),
		CompletionPrice: perMillion(pricing.Completion),
		price:           listPrice(pricing.Prompt, pricing.Completion, pricing.Cached),
		parameters:      parameters,
	}
}

// decode returns the zero value for a missing or different one.
func decode[T any](raw json.RawMessage) T {
	var v, zero T
	if len(raw) == 0 || json.Unmarshal(raw, &v) != nil {
		return zero
	}
	return v
}

// listPrice reads the prices per token; missing or variable ones (-1) are unknown.
func listPrice(prompt, completion, cached string) price {
	in, err1 := strconv.ParseFloat(prompt, 64)
	out, err2 := strconv.ParseFloat(completion, 64)
	if err1 != nil || err2 != nil || in < 0 || out < 0 {
		return price{}
	}
	hit, err := strconv.ParseFloat(cached, 64)
	if err != nil || hit < 0 {
		hit = in
	}
	return price{prompt: in, cached: hit, completion: out, known: true}
}

// perMillion turns a per-token price ("0.00000022") into USD per million tokens ("0.22").
func perMillion(perToken string) string {
	f, err := strconv.ParseFloat(perToken, 64)
	if err != nil || f < 0 {
		return ""
	}
	return strconv.FormatFloat(roundPrice(f*1e6), 'f', -1, 64)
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
