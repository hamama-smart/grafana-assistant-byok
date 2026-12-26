// Package plugin is the backend of our Grafana Assistant replacement: an
// OpenAI-compatible (OpenRouter) chat proxy with admin-controlled models and
// rules, plus the resource endpoints the @grafana/assistant SDK expects.
package plugin

import (
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"github.com/grafana/grafana-plugin-sdk-go/backend"
	"github.com/grafana/grafana-plugin-sdk-go/backend/instancemgmt"
	"github.com/grafana/grafana-plugin-sdk-go/backend/log"
	"github.com/grafana/grafana-plugin-sdk-go/backend/resource/httpadapter"
)

var (
	_ backend.CallResourceHandler   = (*App)(nil)
	_ backend.CheckHealthHandler    = (*App)(nil)
	_ instancemgmt.InstanceDisposer = (*App)(nil)
)

// idleTimeout is how long the provider may send nothing before an answer is given up.
const idleTimeout = 3 * time.Minute

const (
	// usageWait is how long to wait for the usage of a complete answer after the user left.
	usageWait = 10 * time.Second
	// reservedOutput is how many tokens an answer is expected to have at most,
	// unless the request says so.
	reservedOutput = 8000
)

// generationWaits are the pauses before each question about a stopped answer's cost.
var generationWaits = []time.Duration{time.Second, 3 * time.Second, 6 * time.Second}

// unknownPrice stands in for prices that vary (OpenRouter's automatic models),
// when the cost never came. It's high, so stopping early is no way around a limit.
var unknownPrice = price{prompt: 5e-6, cached: 5e-6, completion: 25e-6, known: true}

// maxRequestBytes caps a chat request (long conversations with screenshots).
const maxRequestBytes = 16 << 20

// App is one plugin instance (per org).
type App struct {
	backend.CallResourceHandler
	settings Settings
	client   *http.Client
	models   providerModels
	// openRouter is set when the provider reports what each request cost.
	openRouter bool
}

// NewApp creates an App from the instance settings.
func NewApp(_ context.Context, s backend.AppInstanceSettings) (instancemgmt.Instance, error) {
	settings, err := loadSettings(s)
	if err != nil {
		return nil, err
	}
	// No total timeout: long answers are fine as long as they keep coming (see idleTimeout).
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.ResponseHeaderTimeout = idleTimeout
	app := &App{settings: settings, client: &http.Client{Transport: transport}, openRouter: isOpenRouter(settings.ProviderURL)}
	mux := http.NewServeMux()
	app.routes(mux)
	app.CallResourceHandler = httpadapter.New(mux)
	return app, nil
}

// Dispose releases resources when settings change.
func (a *App) Dispose() { a.client.CloseIdleConnections() }

// CheckHealth reports whether a provider key is configured.
func (a *App) CheckHealth(_ context.Context, _ *backend.CheckHealthRequest) (*backend.CheckHealthResult, error) {
	if a.settings.apiKey == "" {
		return &backend.CheckHealthResult{Status: backend.HealthStatusError, Message: "No provider API key configured"}, nil
	}
	return &backend.CheckHealthResult{Status: backend.HealthStatusOk, Message: "OK"}, nil
}

func (a *App) routes(mux *http.ServeMux) {
	mux.HandleFunc("GET /config", a.handleConfig)
	mux.HandleFunc("GET /models", a.handleModels)
	mux.HandleFunc("POST /chat/completions", a.handleChat)
	mux.HandleFunc("POST /provider/check", a.handleProviderCheck)
	mux.HandleFunc("GET /usage", a.handleOwnUsage)
	mux.HandleFunc("GET /usage/all", a.handleAllUsage)
	// Endpoints the @grafana/assistant SDK calls.
	mux.HandleFunc("GET /api/v1/usage/limits/prompt", a.handleLimits)
	mux.HandleFunc("GET /api/v1/settings/terms", a.handleTerms)
	mux.HandleFunc("/api/events/chats/{chatId}", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) })
	// Grafana Cloud backend features this deployment doesn't have.
	for _, p := range []string{"/api/v2/investigations", "/api/v2/investigations/", "/api/v1/durable-agents", "/api/v1/durable-agents/", "/api/v1/grots", "/api/v1/grots/"} {
		mux.HandleFunc(p, notAvailable)
	}
}

func notAvailable(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusNotImplemented, map[string]any{
		"status":  "error",
		"message": "This Grafana Cloud Assistant feature isn't available in this deployment.",
	})
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

// isAdmin reports whether the calling user is an org admin.
func isAdmin(ctx context.Context) bool {
	u := backend.UserFromContext(ctx)
	return u != nil && u.Role == "Admin"
}

func (a *App) handleConfig(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"configured":    a.settings.apiKey != "",
		"models":        a.offered(r.Context()).recommended(a.settings.Models),
		"defaultModel":  a.settings.DefaultModel,
		"efforts":       Efforts,
		"defaultEffort": a.settings.DefaultEffort,
		"orgRules":      a.settings.OrgRules,
		"isAdmin":       isAdmin(r.Context()),
	})
}

// handleModels lists every model the user can pick: the recommended ones first,
// then the others the provider offers.
func (a *App) handleModels(w http.ResponseWriter, r *http.Request) {
	user := backend.UserFromContext(r.Context())
	if user == nil || user.Login == "" {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Sign in to use the assistant."})
		return
	}
	list := a.offered(r.Context())
	limit := a.settings.Limits.forUser(identify(r, user))
	out := map[string]any{}
	models := list.recommended(a.settings.Models)
	for _, m := range list.all {
		if !m.usable() || a.settings.model(m.ID) != nil || (limit != nil && !a.costKnown(m.price)) {
			continue
		}
		models = append(models, list.info(m.model()))
	}
	out["models"] = models
	if len(list.all) == 0 {
		out["error"] = "The provider's list of models can't be read right now."
	}
	writeJSON(w, http.StatusOK, out)
}

// providerCheck is what the configuration page sends to test a provider
// before (or after) saving it. Empty fields mean the saved values.
type providerCheck struct {
	URL    string `json:"url"`
	APIKey string `json:"apiKey"`
	// Model, if set, is tried with a one-token completion (checks the key and the model ID).
	Model string `json:"model"`
}

// handleProviderCheck (admins only) lists the provider's models and, for a
// model, sends a one-token request, so the configuration page can suggest
// model IDs and say whether the URL, key and model work.
func (a *App) handleProviderCheck(w http.ResponseWriter, r *http.Request) {
	if !isAdmin(r.Context()) {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Only admins can check the provider."})
		return
	}
	var req providerCheck
	if err := json.NewDecoder(io.LimitReader(r.Body, 64<<10)).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid request: " + err.Error()})
		return
	}
	baseURL := strings.TrimSuffix(strings.TrimSpace(req.URL), "/")
	if baseURL == "" {
		baseURL = a.settings.ProviderURL
	}
	key := req.APIKey
	// The saved key only goes to the saved URL.
	if key == "" && baseURL == a.settings.ProviderURL {
		key = a.settings.apiKey
	}
	out := map[string]any{"url": baseURL, "keySet": key != ""}
	models, err := listProviderModels(r.Context(), a.client, baseURL, key)
	if err != nil {
		out["modelsError"] = err.Error()
	} else {
		out["models"] = models
	}
	if req.Model != "" {
		if err := a.tryModel(r.Context(), baseURL, key, req.Model); err != nil {
			out["modelError"] = err.Error()
		} else {
			out["modelOk"] = true
		}
	}
	writeJSON(w, http.StatusOK, out)
}

// tryModel sends a very short completion.
func (a *App) tryModel(ctx context.Context, baseURL, key, model string) error {
	ctx, cancel := context.WithTimeout(ctx, 60*time.Second)
	defer cancel()
	// The same kind of request as a chat: streamed, with a tool, so a model or
	// server that can't do either fails here and not on the first message.
	body := map[string]any{
		"model":    model,
		"messages": []map[string]string{{"role": "user", "content": "Reply with OK."}},
		"stream":   true,
		"tools": []map[string]any{{"type": "function", "function": map[string]any{
			"name": "noop", "description": "Does nothing.",
			"parameters": map[string]any{"type": "object", "properties": map[string]any{}},
		}}},
	}
	limitTokens(body, baseURL, 16)
	reportUsage(body, baseURL)
	payload, _ := json.Marshal(body)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, baseURL+"/chat/completions", bytes.NewReader(payload))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	if key != "" {
		req.Header.Set("Authorization", "Bearer "+key)
	}
	req.Header.Set("X-Title", "Grafana Assistant (BYOK)")
	res, err := a.client.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return fmt.Errorf("the provider returned %d: %s", res.StatusCode, providerMessage(res.Body))
	}
	return nil
}

func (a *App) handleTerms(w http.ResponseWriter, _ *http.Request) {
	// No Grafana Cloud terms apply to a bring-your-own-key deployment.
	writeJSON(w, http.StatusOK, map[string]any{
		"status": "success",
		"data": map[string]any{
			"acceptedTermsAndConditions": true,
			"acceptedVersion":            "1.0.0",
			"version":                    "1.0.0",
			"termsType":                  "byok",
		},
	})
}

// chatRequest is what the frontend sends.
type chatRequest struct {
	Model    string            `json:"model"`
	Effort   string            `json:"effort"`
	Messages []json.RawMessage `json:"messages"`
	Tools    json.RawMessage   `json:"tools,omitempty"`
	// MaxTokens caps the reply (optional).
	MaxTokens int `json:"max_tokens,omitempty"`
}

// findModel returns a recommended model, or any other the provider offers;
// the default one for an empty ID.
func (a *App) findModel(ctx context.Context, id string) (Model, bool) {
	if id == "" {
		id = a.settings.DefaultModel
	}
	if m := a.settings.model(id); m != nil {
		return *m, true
	}
	if m, ok := a.offered(ctx).byID[id]; ok && m.usable() {
		return m.model(), true
	}
	return Model{}, false
}

// upstreamRequest builds the provider request: reasoning effort, org rules
// added to the system prompt, streaming with usage.
func (a *App) upstreamRequest(model Model, req chatRequest) (map[string]any, error) {
	if len(req.Messages) == 0 {
		return nil, fmt.Errorf("no messages")
	}
	messages := make([]any, 0, len(req.Messages)+1)
	if rules := a.settings.OrgRules.Prompt(); rules != "" {
		messages = append(messages, map[string]string{
			"role":    "system",
			"content": "Organization rules set by the Grafana admin. Always follow them:\n" + rules,
		})
	}
	for _, m := range req.Messages {
		messages = append(messages, m)
	}
	body := map[string]any{
		"model":    model.ID,
		"messages": messages,
		"stream":   true,
	}
	openRouter := isOpenRouter(a.settings.ProviderURL)
	reportUsage(body, a.settings.ProviderURL)
	if len(req.Tools) > 0 && string(req.Tools) != "null" && string(req.Tools) != "[]" {
		body["tools"] = req.Tools
	}
	if req.MaxTokens > 0 {
		limitTokens(body, a.settings.ProviderURL, req.MaxTokens)
	}
	if model.Reasoning {
		effort := req.Effort
		if !validEffort(effort) {
			effort = a.settings.DefaultEffort
		}
		switch {
		case openRouter && effort == "none":
			body["reasoning"] = map[string]any{"effort": "none", "exclude": true}
		case openRouter:
			body["reasoning"] = map[string]any{"effort": effort}
		case effort != "none":
			// OpenAI's own name for it, which other servers follow. There is no common way to turn it off.
			body["reasoning_effort"] = effort
		}
	}
	return body, nil
}

// reportUsage asks the provider to send the token counts at the end of the stream.
func reportUsage(body map[string]any, providerURL string) {
	if isOpenRouter(providerURL) {
		body["usage"] = map[string]bool{"include": true}
	} else {
		body["stream_options"] = map[string]bool{"include_usage": true}
	}
}

// limitTokens caps the reply. OpenAI's reasoning models refuse max_tokens;
// other servers may not know the newer name.
func limitTokens(body map[string]any, providerURL string, n int) {
	if providerHost(providerURL) == "api.openai.com" {
		body["max_completion_tokens"] = n
	} else {
		body["max_tokens"] = n
	}
}

// offered is the provider's model list; empty if it can't be read.
func (a *App) offered(ctx context.Context) modelList {
	return a.models.get(ctx, a.client, a.settings.ProviderURL, a.settings.apiKey)
}

// costKnown reports whether requests to a model with this price can be counted
// in dollars. OpenRouter reports the cost of each one.
func (a *App) costKnown(p price) bool { return p.known || a.openRouter }

// unpriced returns the recommended models that users with a limit can't use,
// because nobody knows what they cost.
func (a *App) unpriced(ctx context.Context) []string {
	list, out := a.offered(ctx), []string{}
	for _, m := range a.settings.Models {
		if !a.costKnown(list.price(m)) {
			out = append(out, cmp.Or(m.Label, m.ID))
		}
	}
	return out
}

// isOpenRouter reports whether the provider takes OpenRouter's extra request fields.
func isOpenRouter(providerURL string) bool {
	host := providerHost(providerURL)
	return host == "openrouter.ai" || strings.HasSuffix(host, ".openrouter.ai")
}

func providerHost(providerURL string) string {
	u, err := url.Parse(providerURL)
	if err != nil {
		return ""
	}
	return strings.ToLower(u.Hostname())
}

func (a *App) handleChat(w http.ResponseWriter, r *http.Request) {
	// The key is paid for by the organization: anonymous visitors can't use it.
	user := backend.UserFromContext(r.Context())
	if user == nil || user.Login == "" {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Sign in to use the assistant."})
		return
	}
	if a.settings.apiKey == "" {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "No provider API key configured. Ask an admin to set it on the plugin's configuration page."})
		return
	}
	var req chatRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxRequestBytes)).Decode(&req); err != nil {
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			writeJSON(w, http.StatusRequestEntityTooLarge, map[string]string{"error": "This conversation is too large to send. Start a new one, or choose a smaller context size."})
			return
		}
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid request: " + err.Error()})
		return
	}
	model, ok := a.findModel(r.Context(), req.Model)
	if !ok {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": fmt.Sprintf("The model %q isn't available. Pick another one.", req.Model)})
		return
	}
	body, err := a.upstreamRequest(model, req)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	id := identify(r, user)
	limit := a.settings.Limits.forUser(id)
	list, _ := a.models.known()
	cost := list.price(model)
	if limit != nil && *limit > 0 && !cost.known {
		// Otherwise a model without a price would get around the limit.
		cost = a.offered(r.Context()).price(model)
		if !a.costKnown(cost) {
			writeJSON(w, http.StatusBadRequest, map[string]any{
				"error": fmt.Sprintf("Nobody knows what %s costs, so it can't be used with a monthly limit. Pick another model, or ask a Grafana admin to enter its price.", cmp.Or(model.Label, model.ID)),
				"code":  "unknown_cost",
			})
			return
		}
		if !cost.known {
			cost = unknownPrice
		}
	}
	estimate := estimateRequest(req, cost)
	reserved := estimate
	reserved.Cost += float64(cmp.Or(max(req.MaxTokens, 0), reservedOutput)) * cost.completion
	done, err := trackerFor(r.Context()).begin(r.Context(), id, limit, reserved)
	switch {
	case errors.Is(err, errLimitBusy):
		writeJSON(w, http.StatusTooManyRequests, map[string]any{
			"error": "Your other answers are still being written, and may use up the rest of your monthly limit. Try again when they're done.",
			"code":  "usage_busy", "status": http.StatusTooManyRequests, "retryAfter": 5,
		})
		return
	case err != nil:
		writeJSON(w, http.StatusPaymentRequired, map[string]any{
			"error": limitMessage(*limit, time.Now()), "code": "usage_limit", "status": http.StatusPaymentRequired,
		})
		return
	}
	// A request the provider didn't answer costs nothing.
	answered := false
	defer func() {
		if !answered {
			done(Usage{})
		}
	}()

	ctx, cancel := context.WithCancel(context.WithoutCancel(r.Context()))
	defer cancel()
	// Stopping the answer stops the provider. If the answer was complete, only
	// its usage is still to come, and is waited for.
	var finished atomic.Bool
	defer context.AfterFunc(r.Context(), func() {
		if finished.Load() {
			time.AfterFunc(usageWait, cancel)
		} else {
			cancel()
		}
	})()
	resp, err := a.askProvider(ctx, body)
	if err != nil {
		log.DefaultLogger.Warn("Provider request failed", "error", err)
		writeJSON(w, http.StatusBadGateway, map[string]any{"error": unreachableMessage(a.settings.ProviderURL, err), "status": http.StatusBadGateway})
		return
	}
	// The response may be replaced by a second one.
	defer func() {
		if resp != nil {
			resp.Body.Close()
		}
	}()
	if resp.StatusCode != http.StatusOK {
		msg, _ := io.ReadAll(io.LimitReader(resp.Body, 64<<10))
		if refusesReasoning(resp.StatusCode, msg) && dropReasoning(body) {
			resp.Body.Close()
			if resp, err = a.askProvider(ctx, body); err != nil {
				writeJSON(w, http.StatusBadGateway, map[string]any{"error": unreachableMessage(a.settings.ProviderURL, err), "status": http.StatusBadGateway})
				return
			}
			if resp.StatusCode != http.StatusOK {
				msg, _ = io.ReadAll(io.LimitReader(resp.Body, 64<<10))
			}
		}
		if resp.StatusCode != http.StatusOK {
			log.DefaultLogger.Warn("Provider error", "status", resp.StatusCode, "body", string(msg))
			out := map[string]any{"error": statusMessage(resp.StatusCode), "status": resp.StatusCode, "detail": json.RawMessage(validJSONOr(msg))}
			if s, err := strconv.Atoi(resp.Header.Get("Retry-After")); err == nil && s >= 0 {
				out["retryAfter"] = s
			}
			writeJSON(w, http.StatusBadGateway, out)
			return
		}
	}

	// Relay the SSE stream, flushing each event so the browser sees tokens as they arrive.
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.WriteHeader(http.StatusOK)
	flusher, _ := w.(http.Flusher)
	// Gives up when the provider goes silent, however long the answer is.
	watchdog := time.AfterFunc(idleTimeout, cancel)
	defer watchdog.Stop()
	var meter streamMeter
	// Also when the user stops the answer halfway.
	answered = true
	defer func() {
		if r.Context().Err() == nil && meter.nothing() {
			done(Usage{})
			return
		}
		if meter.cost != nil || (cost.known && !a.openRouter) {
			done(meter.usage(estimate, cost))
			return
		}
		// The answer must not wait for these.
		go func() {
			if a.openRouter && meter.id != "" {
				meter.cost = a.generationCost(meter.id)
			}
			list := a.offered(context.Background())
			if p := list.price(model); p.known {
				cost = p
			} else if p := list.byID[meter.model].price; p.known {
				cost = p
			}
			done(meter.usage(estimate, cost))
		}()
	}()
	buf := make([]byte, 32<<10)
	for {
		n, readErr := resp.Body.Read(buf)
		watchdog.Reset(idleTimeout)
		if n > 0 {
			meter.Write(buf[:n])
			finished.Store(meter.finished)
			if r.Context().Err() == nil {
				if _, err := w.Write(buf[:n]); err != nil && !meter.finished {
					return
				}
				if flusher != nil {
					flusher.Flush()
				}
			}
		}
		if errors.Is(readErr, io.EOF) {
			return
		}
		if readErr != nil {
			if r.Context().Err() == nil {
				// The browser must not take what it got so far for the whole answer.
				log.DefaultLogger.Warn("Provider stream broke off", "error", readErr)
				_, _ = io.WriteString(w, "\n\ndata: {\"error\":{\"message\":\"The AI provider's answer broke off.\"}}\n\n")
			}
			return
		}
	}
}

func (a *App) askProvider(ctx context.Context, body map[string]any) (*http.Response, error) {
	payload, err := json.Marshal(body)
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, a.settings.ProviderURL+"/chat/completions", bytes.NewReader(payload))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+a.settings.apiKey)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "text/event-stream")
	// OpenRouter attribution headers (optional).
	req.Header.Set("X-Title", "Grafana Assistant (BYOK)")
	return a.client.Do(req)
}

const reasoningField = "reasoning_content"

// refusesReasoning reports whether the provider refused a conversation because
// of the reasoning in it. DeepSeek wants it back; Mistral and Groq don't know
// the field, and get it when a conversation goes on with another model.
func refusesReasoning(status int, msg []byte) bool {
	return (status == http.StatusBadRequest || status == http.StatusUnprocessableEntity) && bytes.Contains(msg, []byte(reasoningField))
}

// dropReasoning removes the field from the messages, and reports whether there was any.
func dropReasoning(body map[string]any) bool {
	messages, _ := body["messages"].([]any)
	dropped := false
	for i, x := range messages {
		raw, ok := x.(json.RawMessage)
		if !ok {
			continue
		}
		var m map[string]json.RawMessage
		if json.Unmarshal(raw, &m) != nil || m[reasoningField] == nil {
			continue
		}
		delete(m, reasoningField)
		messages[i], dropped = m, true
	}
	return dropped
}

// generationCost asks OpenRouter what a stopped answer cost. It knows a few
// seconds later; nil if it doesn't.
func (a *App) generationCost(id string) *float64 {
	for _, wait := range generationWaits {
		time.Sleep(wait)
		if cost := a.askGenerationCost(id); cost != nil {
			return cost
		}
	}
	return nil
}

func (a *App) askGenerationCost(id string) *float64 {
	ctx, cancel := context.WithTimeout(context.Background(), usageTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, a.settings.ProviderURL+"/generation?id="+url.QueryEscape(id), nil)
	if err != nil {
		return nil
	}
	req.Header.Set("Authorization", "Bearer "+a.settings.apiKey)
	res, err := a.client.Do(req)
	if err != nil {
		return nil
	}
	defer res.Body.Close()
	var body struct {
		Data struct {
			Cost     *float64 `json:"total_cost"`
			IsBYOK   bool     `json:"is_byok"`
			Upstream *float64 `json:"upstream_inference_cost"`
		} `json:"data"`
	}
	if res.StatusCode != http.StatusOK || json.NewDecoder(res.Body).Decode(&body) != nil || body.Data.Cost == nil {
		return nil
	}
	cost := *body.Data.Cost
	if body.Data.IsBYOK && body.Data.Upstream != nil {
		cost += *body.Data.Upstream
	}
	return &cost
}

// validJSONOr returns b if it's valid JSON, otherwise b as a JSON string.
func validJSONOr(b []byte) []byte {
	if json.Valid(b) {
		return b
	}
	s, _ := json.Marshal(string(b))
	return s
}
