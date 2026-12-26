package plugin

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/grafana/grafana-plugin-sdk-go/backend"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func newTestApp(t *testing.T, jsonData string, key string) *App {
	t.Helper()
	inst, err := NewApp(context.Background(), backend.AppInstanceSettings{
		JSONData:                []byte(jsonData),
		DecryptedSecureJSONData: map[string]string{"apiKey": key},
	})
	require.NoError(t, err)
	return inst.(*App)
}

func call(t *testing.T, a *App, method, path, body string, user *backend.User) *httptest.ResponseRecorder {
	t.Helper()
	mux := http.NewServeMux()
	a.routes(mux)
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	if user != nil {
		req = req.WithContext(backend.WithUser(req.Context(), user))
	}
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	return rec
}

var alice = &backend.User{Login: "alice", Role: "Viewer"}

func TestSettingsDefaults(t *testing.T) {
	s, err := loadSettings(backend.AppInstanceSettings{})
	require.NoError(t, err)
	assert.Equal(t, defaultProviderURL, s.ProviderURL)
	require.Len(t, s.Models, 1)
	assert.Equal(t, s.Models[0].ID, s.DefaultModel)
	assert.Equal(t, "low", s.DefaultEffort)

	s, err = loadSettings(backend.AppInstanceSettings{JSONData: []byte(`{"providerUrl":"http://x/v1/","models":[{"id":"a"},{"id":"b"}],"defaultModel":"zzz","defaultEffort":"extreme"}`)})
	require.NoError(t, err)
	assert.Equal(t, "http://x/v1", s.ProviderURL)
	assert.Equal(t, "a", s.DefaultModel, "an unknown default falls back to the first model")
	assert.Equal(t, "low", s.DefaultEffort)
}

func TestConfigReportsAdminAndModels(t *testing.T) {
	a := newTestApp(t, `{"models":[{"id":"m1","label":"M1","reasoning":true}],"orgRules":"Be brief."}`, "k")
	var cfg map[string]any
	rec := call(t, a, http.MethodGet, "/config", "", &backend.User{Login: "x", Role: "Admin"})
	require.Equal(t, http.StatusOK, rec.Code)
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &cfg))
	assert.Equal(t, true, cfg["isAdmin"])
	assert.Equal(t, true, cfg["configured"])
	assert.Equal(t, []any{map[string]any{"id": "legacy-0", "text": "Be brief.", "enabled": true}}, cfg["orgRules"], "the old text format becomes a rule list")
	assert.Equal(t, "m1", cfg["defaultModel"])

	rec = call(t, a, http.MethodGet, "/config", "", &backend.User{Login: "y", Role: "Viewer"})
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &cfg))
	assert.Equal(t, false, cfg["isAdmin"])
}

func TestUpstreamRequest(t *testing.T) {
	a := newTestApp(t, `{"models":[{"id":"r","reasoning":true},{"id":"plain"}],"defaultEffort":"medium","orgRules":"Use metric units."}`, "k")
	msgs := []json.RawMessage{json.RawMessage(`{"role":"system","content":"sys"}`), json.RawMessage(`{"role":"user","content":"hi"}`)}

	body, err := upstream(t, a, chatRequest{Model: "r", Effort: "high", Messages: msgs, Tools: json.RawMessage(`[{"type":"function"}]`)})
	require.NoError(t, err)
	assert.Equal(t, "r", body["model"])
	assert.Equal(t, map[string]any{"effort": "high"}, body["reasoning"])
	assert.Equal(t, true, body["stream"])
	assert.NotNil(t, body["tools"])
	messages := body["messages"].([]any)
	require.Len(t, messages, 3, "org rules come first, as their own system message")
	assert.Contains(t, messages[0].(map[string]string)["content"], "Use metric units.")

	body, err = upstream(t, a, chatRequest{Model: "r", Effort: "bogus", Messages: msgs})
	require.NoError(t, err)
	assert.Equal(t, map[string]any{"effort": "medium"}, body["reasoning"], "an invalid effort uses the default")
	_, hasTools := body["tools"]
	assert.False(t, hasTools)

	body, err = upstream(t, a, chatRequest{Model: "r", Effort: "none", Messages: msgs})
	require.NoError(t, err)
	assert.Equal(t, map[string]any{"effort": "none", "exclude": true}, body["reasoning"])

	body, err = upstream(t, a, chatRequest{Model: "plain", Effort: "high", Messages: msgs})
	require.NoError(t, err)
	assert.Nil(t, body["reasoning"], "no reasoning for models that don't support it")

	body, err = upstream(t, a, chatRequest{Messages: msgs})
	require.NoError(t, err)
	assert.Equal(t, "r", body["model"], "empty model uses the default")

	_, ok := a.findModel(context.Background(), "unknown")
	assert.False(t, ok)
	_, err = upstream(t, a, chatRequest{Model: "r"})
	assert.Error(t, err)
}

func TestChatStreamsFromProvider(t *testing.T) {
	var got map[string]any
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/models" {
			// Asked for the price, as this provider doesn't report the cost.
			http.NotFound(w, r)
			return
		}
		assert.Equal(t, "/v1/chat/completions", r.URL.Path)
		assert.Equal(t, "Bearer secret", r.Header.Get("Authorization"))
		_ = json.NewDecoder(r.Body).Decode(&got)
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = io.WriteString(w, "data: {\"choices\":[{\"delta\":{\"content\":\"hi\"}}]}\n\ndata: [DONE]\n\n")
	}))
	defer provider.Close()

	a := newTestApp(t, `{"providerUrl":"`+provider.URL+`/v1","models":[{"id":"m"}]}`, "secret")
	rec := call(t, a, http.MethodPost, "/chat/completions", `{"model":"m","messages":[{"role":"user","content":"x"}]}`, alice)
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	assert.Equal(t, "text/event-stream", rec.Header().Get("Content-Type"))
	assert.Contains(t, rec.Body.String(), `"content":"hi"`)
	assert.Equal(t, "m", got["model"])
}

func TestChatErrors(t *testing.T) {
	a := newTestApp(t, `{"models":[{"id":"m"}]}`, "")
	assert.Equal(t, http.StatusServiceUnavailable, call(t, a, http.MethodPost, "/chat/completions", `{}`, alice).Code)

	a = newTestApp(t, `{"models":[{"id":"m"}]}`, "k")
	assert.Equal(t, http.StatusBadRequest, call(t, a, http.MethodPost, "/chat/completions", `{"model":"other","messages":[{}]}`, alice).Code)
	assert.Equal(t, http.StatusBadRequest, call(t, a, http.MethodPost, "/chat/completions", `not json`, alice).Code)

	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusPaymentRequired)
		_, _ = io.WriteString(w, `{"error":{"message":"Insufficient credits"}}`)
	}))
	defer provider.Close()
	a = newTestApp(t, `{"providerUrl":"`+provider.URL+`","models":[{"id":"m"}]}`, "k")
	rec := call(t, a, http.MethodPost, "/chat/completions", `{"messages":[{"role":"user","content":"x"}]}`, alice)
	assert.Equal(t, http.StatusBadGateway, rec.Code)
	assert.Contains(t, rec.Body.String(), "Insufficient credits")
}

func TestChatNeedsSignIn(t *testing.T) {
	a := newTestApp(t, `{"models":[{"id":"m"}]}`, "k")
	for _, u := range []*backend.User{nil, {Role: "Viewer"}} {
		assert.Equal(t, http.StatusForbidden, call(t, a, http.MethodPost, "/chat/completions", `{"messages":[{}]}`, u).Code)
	}
}

func TestChatReportsProviderStatus(t *testing.T) {
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Retry-After", "7")
		w.WriteHeader(http.StatusTooManyRequests)
	}))
	defer provider.Close()
	a := newTestApp(t, `{"providerUrl":"`+provider.URL+`","models":[{"id":"m"}]}`, "k")
	rec := call(t, a, http.MethodPost, "/chat/completions", `{"messages":[{"role":"user","content":"x"}]}`, alice)
	var out struct{ Status, RetryAfter int }
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &out))
	assert.Equal(t, 429, out.Status)
	assert.Equal(t, 7, out.RetryAfter)
}

func TestChatReportsBrokenStream(t *testing.T) {
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(w, "data: {\"choices\":[{\"delta\":{\"content\":\"hi\"}}]}\n\n")
		w.(http.Flusher).Flush()
		panic(http.ErrAbortHandler) // drops the connection
	}))
	defer provider.Close()
	a := newTestApp(t, `{"providerUrl":"`+provider.URL+`","models":[{"id":"m"}]}`, "k")
	rec := call(t, a, http.MethodPost, "/chat/completions", `{"messages":[{"role":"user","content":"x"}]}`, alice)
	assert.Contains(t, rec.Body.String(), `"content":"hi"`)
	assert.Contains(t, rec.Body.String(), "broke off")
}

func TestRequestFieldsPerProvider(t *testing.T) {
	msgs := []json.RawMessage{json.RawMessage(`{"role":"user","content":"x"}`)}
	a := newTestApp(t, `{"providerUrl":"https://api.openai.com/v1","models":[{"id":"m","reasoning":true}]}`, "k")
	body, err := upstream(t, a, chatRequest{Effort: "high", Messages: msgs})
	require.NoError(t, err)
	assert.Equal(t, "high", body["reasoning_effort"])
	assert.NotContains(t, body, "reasoning")
	assert.NotContains(t, body, "usage")
	assert.Equal(t, map[string]bool{"include_usage": true}, body["stream_options"])

	// OpenAI's reasoning models refuse max_tokens.
	body, err = upstream(t, a, chatRequest{MaxTokens: 50, Messages: msgs})
	require.NoError(t, err)
	assert.Equal(t, 50, body["max_completion_tokens"])
	assert.NotContains(t, body, "max_tokens")
	b := newTestApp(t, `{"providerUrl":"http://localhost:11434/v1","models":[{"id":"m"}]}`, "k")
	body, err = upstream(t, b, chatRequest{MaxTokens: 50, Messages: msgs})
	require.NoError(t, err)
	assert.Equal(t, 50, body["max_tokens"])

	assert.True(t, isOpenRouter("https://openrouter.ai/api/v1"))
	assert.False(t, isOpenRouter("https://notopenrouter.ai/v1"))
}

func TestModelListFailureIsRetriedSoon(t *testing.T) {
	fail := true
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		if fail {
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
		_, _ = io.WriteString(w, `{"data":[{"id":"m","context_length":200000}]}`)
	}))
	defer provider.Close()
	var p providerModels
	cancelled, cancel := context.WithCancel(context.Background())
	cancel()
	assert.Empty(t, p.get(cancelled, provider.Client(), provider.URL, "").all)
	assert.Less(t, time.Until(p.next), 2*time.Minute)
	fail = false
	p.next = time.Time{}
	assert.Equal(t, 200000, p.get(cancelled, provider.Client(), provider.URL, "").byID["m"].ContextLength, "a closed page doesn't cancel the lookup")
}

func TestSDKEndpoints(t *testing.T) {
	a := newTestApp(t, `{}`, "k")
	var limits struct {
		Status string `json:"status"`
		Data   struct {
			Total, Limit int
			Month        string
		} `json:"data"`
	}
	require.NoError(t, json.Unmarshal(call(t, a, http.MethodGet, "/api/v1/usage/limits/prompt", "", nil).Body.Bytes(), &limits))
	assert.Equal(t, "success", limits.Status)
	assert.Zero(t, limits.Data.Limit, "no limit for BYOK")
	assert.NotEmpty(t, limits.Data.Month)

	var terms struct {
		Data map[string]any `json:"data"`
	}
	require.NoError(t, json.Unmarshal(call(t, a, http.MethodGet, "/api/v1/settings/terms", "", nil).Body.Bytes(), &terms))
	assert.Equal(t, true, terms.Data["acceptedTermsAndConditions"])

	assert.Equal(t, http.StatusNoContent, call(t, a, http.MethodPost, "/api/events/chats/abc", "{}", nil).Code)
	assert.Equal(t, http.StatusNotImplemented, call(t, a, http.MethodGet, "/api/v2/investigations", "", nil).Code)
	assert.Equal(t, http.StatusNotImplemented, call(t, a, http.MethodPost, "/api/v1/durable-agents/x", "", nil).Code)
}

func TestHealth(t *testing.T) {
	res, err := newTestApp(t, `{}`, "").CheckHealth(context.Background(), nil)
	require.NoError(t, err)
	assert.Equal(t, backend.HealthStatusError, res.Status)
	res, err = newTestApp(t, `{}`, "k").CheckHealth(context.Background(), nil)
	require.NoError(t, err)
	assert.Equal(t, backend.HealthStatusOk, res.Status)
}

func TestOrgRules(t *testing.T) {
	var r Rules
	require.NoError(t, json.Unmarshal([]byte(`"Use Celsius.\n\n  Be brief. "`), &r))
	assert.Equal(t, Rules{{ID: "legacy-0", Text: "Use Celsius.", Enabled: true}, {ID: "legacy-2", Text: "Be brief.", Enabled: true}}, r)

	require.NoError(t, json.Unmarshal([]byte(`[{"id":"a","text":"One"},{"id":"b","text":"Off","enabled":false},{"text":"  multi\n line  "}]`), &r))
	assert.Equal(t, "- One\n- multi line", r.Prompt(), "disabled and empty rules are left out")
	assert.Equal(t, "rule-2", r[2].ID)

	a := newTestApp(t, `{"models":[{"id":"m"}],"orgRules":[{"id":"a","text":"Off","enabled":false}]}`, "k")
	body, err := upstream(t, a, chatRequest{Model: "m", Messages: []json.RawMessage{json.RawMessage(`{"role":"user","content":"hi"}`)}})
	require.NoError(t, err)
	assert.Len(t, body["messages"].([]any), 1, "no system message when every rule is off")
}

func TestModelContextSizes(t *testing.T) {
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		assert.Equal(t, "/v1/models", r.URL.Path)
		_, _ = w.Write([]byte(`{"data":[{"id":"big","context_length":1000000},{"id":"small","top_provider":{"context_length":32768}}]}`))
	}))
	defer provider.Close()
	a := newTestApp(t, `{"providerUrl":"`+provider.URL+`/v1","models":[{"id":"big"},{"id":"small","defaultContext":64000},{"id":"set","contextLength":200000,"defaultContext":50000},{"id":"unknown"}]}`, "k")
	var cfg struct {
		Models []modelInfo `json:"models"`
	}
	rec := call(t, a, http.MethodGet, "/config", "", &backend.User{Login: "x", Role: "Viewer"})
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &cfg))
	got := map[string][2]int{}
	for _, m := range cfg.Models {
		got[m.ID] = [2]int{m.ContextLength, m.DefaultContext}
	}
	assert.Equal(t, [2]int{1000000, 128000}, got["big"], "detected window, default capped at 128k")
	assert.Equal(t, [2]int{32768, 32768}, got["small"], "a default above the window is clamped")
	assert.Equal(t, [2]int{200000, 50000}, got["set"], "admin values win")
	assert.Equal(t, [2]int{65536, 65536}, got["unknown"], "fallback when nobody knows")
}

func TestProviderCheck(t *testing.T) {
	var auth []string
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		auth = append(auth, r.Header.Get("Authorization"))
		switch r.URL.Path {
		case "/v1/models":
			_, _ = io.WriteString(w, `{"data":[{"id":"b/vision","name":"B","context_length":1000,"architecture":{"input_modalities":["text","image"]},"supported_parameters":["reasoning","tools"],"pricing":{"prompt":"0.00000022","completion":"0.000001"}},{"id":"a/text"}]}`)
		case "/v1/chat/completions":
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			if body["model"] != "b/vision" {
				w.WriteHeader(http.StatusBadRequest)
				_, _ = io.WriteString(w, `{"error":{"message":"not a valid model ID"}}`)
				return
			}
			// The check asks for what a chat needs: a stream and tools.
			assert.Equal(t, true, body["stream"])
			assert.NotEmpty(t, body["tools"])
			_, _ = io.WriteString(w, "data: [DONE]\n\n")
		}
	}))
	defer provider.Close()
	a := newTestApp(t, `{"providerUrl":"`+provider.URL+`/v1"}`, "saved")
	admin := &backend.User{Login: "x", Role: "Admin"}

	assert.Equal(t, http.StatusForbidden, call(t, a, http.MethodPost, "/provider/check", `{}`, &backend.User{Role: "Editor"}).Code)

	var out struct {
		Models     []providerModel `json:"models"`
		ModelOk    bool            `json:"modelOk"`
		ModelError string          `json:"modelError"`
	}
	rec := call(t, a, http.MethodPost, "/provider/check", `{"model":"b/vision"}`, admin)
	require.Equal(t, http.StatusOK, rec.Code)
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &out))
	require.Len(t, out.Models, 2)
	assert.Equal(t, "a/text", out.Models[0].ID, "sorted by ID")
	assert.Equal(t, providerModel{ID: "b/vision", Name: "B", ContextLength: 1000, Vision: true, Reasoning: true, PromptPrice: "0.22", CompletionPrice: "1"}, out.Models[1])
	assert.True(t, out.ModelOk)
	assert.Equal(t, []string{"Bearer saved", "Bearer saved"}, auth)

	rec = call(t, a, http.MethodPost, "/provider/check", `{"model":"nope","apiKey":"new"}`, admin)
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &out))
	assert.Contains(t, out.ModelError, "not a valid model ID")
	assert.Equal(t, "Bearer new", auth[len(auth)-1])

	// The saved key is never sent to another URL.
	other := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		assert.Empty(t, r.Header.Get("Authorization"))
		w.WriteHeader(http.StatusUnauthorized)
	}))
	defer other.Close()
	rec = call(t, a, http.MethodPost, "/provider/check", `{"url":"`+other.URL+`"}`, admin)
	assert.Contains(t, rec.Body.String(), "modelsError")
}

// upstream builds the provider request for one of the test's models.
func upstream(t *testing.T, a *App, req chatRequest) (map[string]any, error) {
	t.Helper()
	m, ok := a.findModel(context.Background(), req.Model)
	require.True(t, ok)
	return a.upstreamRequest(m, req)
}

func TestUsersCanPickAnyModel(t *testing.T) {
	var sent map[string]any
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/models") {
			_, _ = io.WriteString(w, `{"data":[
				{"id":"z/new","name":"New","context_length":200000,"supported_parameters":["tools","reasoning"],"architecture":{"input_modalities":["text","image"]},"pricing":{"prompt":"0.000003","completion":"0.000015"}},
				{"id":"a/no-tools","supported_parameters":["temperature"]},
				{"id":"text-embedding-3-small"},
				{"id":"rec","context_length":1000}]}`)
			return
		}
		_ = json.NewDecoder(r.Body).Decode(&sent)
		_, _ = io.WriteString(w, "data: [DONE]\n\n")
	}))
	defer provider.Close()
	a := newTestApp(t, `{"providerUrl":"`+provider.URL+`","models":[{"id":"rec","label":"Ours"}]}`, "k")
	viewer := &backend.User{Login: "v", Role: "Viewer"}
	var res struct{ Models []modelInfo }
	require.NoError(t, json.Unmarshal(call(t, a, http.MethodGet, "/models", "", viewer).Body.Bytes(), &res))
	require.Len(t, res.Models, 2, "models the assistant can't use are left out")
	assert.Equal(t, "Ours", res.Models[0].Label)
	assert.True(t, res.Models[0].Recommended)
	m := res.Models[1]
	assert.Equal(t, "New", m.Label)
	assert.False(t, m.Recommended)
	assert.True(t, m.Vision)
	assert.Equal(t, []int{200000, defaultContextCap}, []int{m.ContextLength, m.DefaultContext})
	assert.Equal(t, []float64{3, 15}, []float64{*m.PromptPrice, *m.CompletionPrice})

	ask := func(model string) int {
		return call(t, a, http.MethodPost, "/chat/completions", `{"model":"`+model+`","effort":"high","messages":[{"role":"user","content":"x"}]}`, viewer).Code
	}
	assert.Equal(t, 200, ask("z/new"))
	assert.Equal(t, "z/new", sent["model"])
	assert.Equal(t, "high", sent["reasoning_effort"])
	assert.Equal(t, 400, ask("a/no-tools"))
	assert.Equal(t, 400, ask("made-up"))
	assert.Equal(t, http.StatusForbidden, call(t, a, http.MethodGet, "/models", "", nil).Code)
}
