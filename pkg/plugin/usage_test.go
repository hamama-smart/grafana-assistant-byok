package plugin

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/grafana/grafana-plugin-sdk-go/backend"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func num(f float64) *float64 { return &f }

func TestLimitForUser(t *testing.T) {
	l := Limits{Default: num(5), Users: []UserLimit{
		{UID: "u1", Login: "alice", Limit: num(20)},
		{UID: "u2", Login: "bob"},
		{Login: "carol", Limit: num(0)},
	}}
	assert.Equal(t, 20.0, *l.forUser(userID{UID: "u1", Login: "renamed"}), "the limit follows the ID, not the name")
	assert.Nil(t, l.forUser(userID{UID: "u2", Login: "bob"}), "no limit")
	assert.Equal(t, 0.0, *l.forUser(userID{UID: "u3", Login: "carol"}), "by login without an ID")
	assert.Equal(t, 5.0, *l.forUser(userID{UID: "u9", Login: "alice"}), "someone who took over a name gets the default")
	assert.Equal(t, 20.0, *l.forUser(userID{Login: "alice"}), "by login when Grafana doesn't say who it is")
	assert.Nil(t, Limits{}.forUser(userID{UID: "u1"}))
}

func TestLimitMessage(t *testing.T) {
	december := time.Date(2026, 12, 26, 23, 0, 0, 0, time.UTC)
	assert.Contains(t, limitMessage(5, december), "($5.00). It starts over on January 1.")
	assert.Contains(t, limitMessage(0, december), "hasn't given you access")
}

func TestMeter(t *testing.T) {
	estimate := Usage{Tokens: 100, Requests: 1}
	p := price{prompt: 0.01, cached: 0.001, completion: 0.1}
	read := func(chunks ...string) Usage {
		var m streamMeter
		for _, c := range chunks {
			m.Write([]byte(c))
		}
		return m.usage(estimate, p)
	}
	// Split anywhere, also inside the usage event.
	assert.Equal(t, Usage{Tokens: 30, Cost: 0.5, Requests: 1},
		read(": OPENROUTER PROCESSING\n\ndata: {\"choices\":[{\"delta\":{\"content\":\"hi\"}}]}\n\ndata: {\"usage\":{\"prompt_tok", "ens\":10,\"completion_tokens\":20,\"cost\":0.5}}\r\n\r\ndata: [DONE]\n\n"))
	// The provider doesn't say what it cost: its list price.
	assert.InDelta(t, 10*0.01+20*0.1, read("data: {\"usage\":{\"prompt_tokens\":10,\"completion_tokens\":20}}\n\n").Cost, 1e-9)
	// Repeated input is cheaper; OpenAI's and DeepSeek's names for it.
	for _, cached := range []string{`"prompt_tokens_details":{"cached_tokens":8}`, `"prompt_cache_hit_tokens":8`} {
		assert.InDelta(t, 2*0.01+8*0.001, read("data: {\"usage\":{\"prompt_tokens\":10,"+cached+"}}\n").Cost, 1e-9)
	}
	// Stopped before the numbers came.
	stopped := read("data: {\"choices\":[{\"delta\":{\"content\":\"" + strings.Repeat("a", 400) + "\"}}]}\n\n")
	assert.Equal(t, int64(200), stopped.Tokens)
	assert.InDelta(t, 100*0.01+100*0.1, stopped.Cost, 1e-9)
	// OpenRouter with the organization's own provider key.
	assert.InDelta(t, 0.21, read("data: {\"usage\":{\"cost\":0.01,\"is_byok\":true,\"cost_details\":{\"upstream_inference_cost\":0.2}}}\n\n").Cost, 1e-9)
	// A line too long to keep is skipped, and the next one read.
	assert.Equal(t, 0.5, read("data: "+strings.Repeat("x", maxEventBytes), "x\ndata: {\"usage\":{\"cost\":0.5}}\n").Cost)
}

func TestEstimateRequest(t *testing.T) {
	req := chatRequest{Messages: []json.RawMessage{
		json.RawMessage(`{"role":"user","content":"` + strings.Repeat("a", 400) + `"}`),
		json.RawMessage(`{"role":"user","content":[{"type":"text","text":"` + strings.Repeat("a", 40) + `"},{"type":"image_url","image_url":{"url":"data:image/png;base64,` + strings.Repeat("A", 100000) + `"}}]}`),
	}}
	assert.Equal(t, int64(110+tokensPerImage), estimateRequest(req, price{}).Tokens, "a picture's size isn't text")
}

// memoryStore is a store shared by "replicas" in tests.
type memoryStore struct {
	mu   sync.Mutex
	data map[string]map[string]Usage
	fail error
	slow time.Duration
}

func (s *memoryStore) load(_ context.Context, month string) (map[string]Usage, error) {
	time.Sleep(s.slow)
	return s.add(context.Background(), usageBatch{month: month})
}

func (s *memoryStore) add(_ context.Context, b usageBatch) (map[string]Usage, error) {
	month, d := b.month, b.usage
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.fail != nil {
		return nil, s.fail
	}
	if s.data == nil {
		s.data = map[string]map[string]Usage{}
	}
	if s.data[month] == nil {
		s.data[month] = map[string]Usage{}
	}
	out := map[string]Usage{}
	for k, x := range d {
		s.data[month][k] = s.data[month][k].plus(x)
	}
	for k, x := range s.data[month] {
		out[k] = x
	}
	return out, nil
}

func (s *memoryStore) of(month, key string) Usage {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.data[month][key]
}

func eventually(t *testing.T, ok func() bool, msg string) {
	t.Helper()
	require.Eventually(t, ok, 2*time.Second, 2*time.Millisecond, msg)
}

func TestTrackerCountsAndStops(t *testing.T) {
	ctx, store := context.Background(), &memoryStore{}
	tr := newUsageTracker(store)
	alice := userID{UID: "u1", Login: "alice"}
	use := func(cost float64) bool {
		done, err := tr.begin(ctx, alice, num(1), Usage{})
		if err == nil {
			done(Usage{Cost: cost, Tokens: 10, Requests: 1})
			done(Usage{Cost: 100})
		}
		return err == nil
	}
	assert.True(t, use(0.6))
	assert.True(t, use(0.6), "still under the limit when it started")
	assert.False(t, use(0.6))
	assert.InDelta(t, 1.2, tr.used(ctx, alice).Cost, 1e-9)
	assert.Zero(t, tr.used(ctx, userID{UID: "u2", Login: "bob"}).Cost)
	month := monthOf(time.Now())
	eventually(t, func() bool { return store.of(month, "u1").Requests == 2 }, "saved once each")

	// A restarted Grafana goes on from what was saved.
	_, err := newUsageTracker(store).begin(ctx, alice, num(1), Usage{})
	assert.ErrorIs(t, err, errLimitReached)
}

func TestTrackerReservesRunningRequests(t *testing.T) {
	tr := newUsageTracker(&memoryStore{})
	u := userID{UID: "u1", Login: "a"}
	for cost, want := range map[float64]int{0.5: 2, 0: maxRunning, 100: 1} {
		var finish []func(Usage)
		for range 10 {
			if done, err := tr.begin(context.Background(), u, num(1), Usage{Cost: cost}); err == nil {
				finish = append(finish, done)
			} else {
				assert.ErrorIs(t, err, errLimitBusy, "the limit isn't reached yet")
			}
		}
		assert.Len(t, finish, want)
		for _, done := range finish {
			done(Usage{})
		}
		assert.Empty(t, tr.running, "requests that failed cost nothing")
	}
	for range 10 {
		_, err := tr.begin(context.Background(), userID{UID: "u2"}, nil, Usage{Cost: 5})
		assert.NoError(t, err, "only users with a limit wait")
	}
}

func TestTrackerNewMonth(t *testing.T) {
	store := &memoryStore{}
	tr := newUsageTracker(store)
	now := time.Date(2026, 12, 31, 23, 59, 0, 0, time.UTC)
	var mu sync.Mutex
	tr.now = func() time.Time { mu.Lock(); defer mu.Unlock(); return now }
	u := userID{UID: "u1", Login: "a"}
	done, _ := tr.begin(context.Background(), u, num(1), Usage{})
	done(Usage{Cost: 2, Requests: 1})
	_, err := tr.begin(context.Background(), u, num(1), Usage{})
	assert.Error(t, err)
	eventually(t, func() bool { return store.of("2026-12", "u1").Cost == 2 }, "December saved")
	mu.Lock()
	now = now.Add(2 * time.Minute)
	mu.Unlock()
	_, err = tr.begin(context.Background(), u, num(1), Usage{})
	assert.NoError(t, err)
	assert.Equal(t, 2.0, store.of("2026-12", "u1").Cost)
}

func TestTrackerWhenStorageFails(t *testing.T) {
	store := &memoryStore{fail: errors.New("down")}
	tr := newUsageTracker(store)
	u := userID{UID: "u1", Login: "a"}
	done, err := tr.begin(context.Background(), u, num(1), Usage{})
	require.NoError(t, err, "answers don't stop because the storage does")
	done(Usage{Cost: 2, Requests: 1})
	_, err = tr.begin(context.Background(), u, num(1), Usage{})
	assert.Error(t, err, "but it still counts")
	done, _ = tr.begin(context.Background(), u, nil, Usage{})
	done(Usage{Cost: 3, Requests: 1})
	assert.Equal(t, 5.0, tr.used(context.Background(), u).Cost, "also what comes after the batch that waits")
	rows, problem := tr.all(context.Background())
	assert.Equal(t, "down", problem)
	assert.Len(t, rows, 1)

	store.mu.Lock()
	store.fail = nil
	store.mu.Unlock()
	tr.mu.Lock()
	tr.retrying = false
	tr.mu.Unlock()
	eventually(t, func() bool { tr.save(); return store.of(monthOf(time.Now()), "u1").Cost == 5 }, "saved once it's back")
	assert.Equal(t, 5.0, tr.used(context.Background(), u).Cost)
}

func TestTrackerWaitsForTheFirstRead(t *testing.T) {
	month := monthOf(time.Now())
	store := &memoryStore{slow: 100 * time.Millisecond, data: map[string]map[string]Usage{month: {"u1": {Cost: 100}}}}
	tr := newUsageTracker(store)
	var passed atomic.Int32
	var wg sync.WaitGroup
	for range 10 {
		wg.Go(func() {
			if _, err := tr.begin(context.Background(), userID{UID: "u1"}, num(1), Usage{}); err == nil {
				passed.Add(1)
			}
		})
	}
	wg.Wait()
	assert.Zero(t, passed.Load())
}

// signedIn is a request as Grafana passes it on, with the token that says who sent it.
func signedIn(uid, body string) *http.Request {
	r := httptest.NewRequest(http.MethodPost, "/chat/completions", strings.NewReader(body))
	claims := base64.RawURLEncoding.EncodeToString([]byte(`{"type":"user","username":"x","identifier":"` + uid + `"}`))
	r.Header.Set("X-Grafana-Id", "e30."+claims+".c2ln")
	return r
}

func TestIdentify(t *testing.T) {
	bob := &backend.User{Login: "bob"}
	assert.Equal(t, userID{UID: "u1", Login: "bob"}, identify(signedIn("u1", ""), bob))
	for _, token := range []string{"", "a.b", "a.!.c", "a.e30.c"} {
		r := httptest.NewRequest(http.MethodGet, "/", nil)
		r.Header.Set("X-Grafana-Id", token)
		assert.Equal(t, userID{Login: "bob"}, identify(r, bob), token)
	}
}

// chatApp is an app with an empty count and a provider that answers a chat with `chat`.
func chatApp(t *testing.T, models, settings string, chat http.HandlerFunc) *App {
	t.Helper()
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/models") {
			_, _ = io.WriteString(w, `{"data":[`+models+`]}`)
			return
		}
		chat(w, r)
	}))
	t.Cleanup(provider.Close)
	trackersMu.Lock()
	clear(trackers)
	trackersMu.Unlock()
	return newTestApp(t, `{"providerUrl":"`+provider.URL+`","models":[{"id":"m"}],`+settings+`}`, "k")
}

func askAs(a *App, ctx context.Context, uid, login string) *httptest.ResponseRecorder {
	w := httptest.NewRecorder()
	r := signedIn(uid, `{"messages":[{"role":"user","content":"hello"}]}`)
	a.handleChat(w, r.WithContext(backend.WithUser(ctx, &backend.User{Login: login})))
	return w
}

func usedBy(uid string) Usage {
	return trackerFor(context.Background()).used(context.Background(), userID{UID: uid})
}

func TestRenamingIsNoWayAroundALimit(t *testing.T) {
	a := chatApp(t, `{"id":"m","pricing":{"prompt":"0","completion":"0"}}`, `"limits":{"default":1,"users":[{"uid":"boss","login":"boss"},{"uid":"out","login":"out","limit":0}]}`,
		func(w http.ResponseWriter, _ *http.Request) {
			_, _ = io.WriteString(w, "data: {\"usage\":{\"cost\":2}}\n\n")
		})
	ctx := context.Background()
	assert.Equal(t, 200, askAs(a, ctx, "u1", "al").Code)
	for _, login := range []string{"al", "al2", "boss", "boss@example.com"} {
		assert.Equal(t, http.StatusPaymentRequired, askAs(a, ctx, "u1", login).Code, login)
	}
	assert.Zero(t, usedBy("boss"))
	assert.Equal(t, http.StatusPaymentRequired, askAs(a, ctx, "out", "someone").Code)
}

func TestManyAnswersAtOnceStayNearTheLimit(t *testing.T) {
	release := make(chan struct{})
	a := chatApp(t, `{"id":"m","pricing":{"prompt":"0.000005","completion":"0.000025"}}`, `"limits":{"default":1}`,
		func(w http.ResponseWriter, _ *http.Request) {
			<-release
			_, _ = io.WriteString(w, "data: {\"usage\":{\"cost\":0.8}}\n\n")
		})
	var wg sync.WaitGroup
	var ok, busy atomic.Int32
	for range 50 {
		wg.Go(func() {
			switch w := askAs(a, context.Background(), "u1", "al"); w.Code {
			case 200:
				ok.Add(1)
			case http.StatusTooManyRequests:
				busy.Add(1)
				assert.Contains(t, w.Body.String(), "usage_busy")
			}
		})
	}
	eventually(t, func() bool { return busy.Load() == 50-maxRunning }, "the others are refused")
	close(release)
	wg.Wait()
	assert.Equal(t, int32(maxRunning), ok.Load())
	assert.Equal(t, http.StatusPaymentRequired, askAs(a, context.Background(), "u1", "al").Code)
}

func TestErrorInsteadOfAnAnswerIsFree(t *testing.T) {
	for _, event := range []string{
		`{"error":{"code":429,"message":"busy"}}`,
		`{"id":"gen-1","error":{"code":429,"message":"busy"},"choices":[{"index":0,"delta":{"content":""},"finish_reason":"error"}]}`,
	} {
		a := chatApp(t, `{"id":"m","pricing":{"prompt":"1","completion":"1"}}`, `"limits":{"default":1}`,
			func(w http.ResponseWriter, _ *http.Request) {
				_, _ = io.WriteString(w, ": PROCESSING\n\ndata: "+event+"\n\n")
			})
		assert.Equal(t, 200, askAs(a, context.Background(), "u1", "al").Code)
		assert.Zero(t, usedBy("u1"), event)
	}
}

func TestReasoningIsDroppedForProvidersThatRefuseIt(t *testing.T) {
	var bodies []string
	a := chatApp(t, `{"id":"m","pricing":{"prompt":"0","completion":"0"}}`, `"limits":{"default":1}`,
		func(w http.ResponseWriter, r *http.Request) {
			b, _ := io.ReadAll(r.Body)
			bodies = append(bodies, string(b))
			if bytes.Contains(b, []byte("reasoning_content")) {
				writeJSON(w, 422, map[string]string{"detail": "messages.1.assistant.reasoning_content: Extra inputs are not permitted"})
				return
			}
			_, _ = io.WriteString(w, "data: {\"choices\":[{\"delta\":{\"content\":\"hi\"}}],\"usage\":{\"cost\":0.25}}\n\n")
		})
	ask := func(message string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		r := signedIn("u1", `{"messages":[{"role":"user","content":"a"},`+message+`]}`)
		a.handleChat(w, r.WithContext(backend.WithUser(context.Background(), &backend.User{Login: "al"})))
		return w
	}
	w := ask(`{"role":"assistant","content":"b","reasoning_content":"","tool_calls":[{"id":"c1"}]}`)
	assert.Equal(t, 200, w.Code)
	assert.Contains(t, w.Body.String(), "hi")
	assert.Len(t, bodies, 2)
	assert.Contains(t, bodies[1], `"tool_calls":[{"id":"c1"}]`, "the rest of the message stays")
	assert.Equal(t, Usage{Login: "al", Cost: 0.25, Requests: 1}, usedBy("u1"), "counted once")

	// Nothing to drop: the provider's error is shown, not asked for again.
	bodies = nil
	assert.Equal(t, http.StatusBadGateway, ask(`{"role":"user","content":"what is reasoning_content?"}`).Code)
	assert.Len(t, bodies, 1)
}

// stopAfter asks, and leaves as soon as the provider has sent its first part.
func stopAfter(a *App, sent <-chan struct{}) {
	ctx, cancel := context.WithCancel(context.Background())
	finished := make(chan struct{})
	go func() { askAs(a, ctx, "u1", "al"); close(finished) }()
	<-sent
	time.Sleep(50 * time.Millisecond)
	cancel()
	<-finished
}

func TestLeavingACompleteAnswerStillCountsIt(t *testing.T) {
	sent, left := make(chan struct{}), make(chan struct{})
	a := chatApp(t, `{"id":"m","pricing":{"prompt":"0","completion":"0.000001"}}`, `"limits":{"default":1}`,
		func(w http.ResponseWriter, _ *http.Request) {
			_, _ = io.WriteString(w, "data: {\"choices\":[{\"delta\":{\"content\":\"hi\"},\"finish_reason\":\"stop\"}]}\n\n")
			w.(http.Flusher).Flush()
			close(sent)
			<-left
			// Mostly thinking that wasn't shown.
			_, _ = io.WriteString(w, "data: {\"usage\":{\"prompt_tokens\":1,\"completion_tokens\":500000}}\n\n")
		})
	time.AfterFunc(200*time.Millisecond, func() { close(left) })
	stopAfter(a, sent)
	eventually(t, func() bool { return usedBy("u1").Cost == 0.5 }, "the usage came after the user left")
}

func TestStoppedOpenRouterAnswers(t *testing.T) {
	old := generationWaits
	generationWaits = []time.Duration{time.Millisecond, time.Millisecond}
	defer func() { generationWaits = old }()
	const text = 4000
	for name, test := range map[string]struct {
		generation, model string
		want              float64
	}{
		"OpenRouter says what it cost":    {`{"data":{"total_cost":0.25}}`, "", 0.25},
		"by the model that was picked":    {``, "picked", text / charsPerToken * 0.0001},
		"a high price when nobody knows":  {``, "", text / charsPerToken * unknownPrice.completion},
		"with the organization's own key": {`{"data":{"total_cost":0.01,"is_byok":true,"upstream_inference_cost":0.2}}`, "", 0.21},
	} {
		t.Run(name, func(t *testing.T) {
			sent, tries := make(chan struct{}), 0
			a := chatApp(t, `{"id":"m","pricing":{"prompt":"-1","completion":"-1"}},{"id":"picked","pricing":{"prompt":"0","completion":"0.0001"}}`, `"limits":{"default":9}`,
				func(w http.ResponseWriter, r *http.Request) {
					if strings.HasSuffix(r.URL.Path, "/generation") {
						assert.Equal(t, "gen-1", r.URL.Query().Get("id"))
						if tries++; tries == 1 || test.generation == "" {
							writeJSON(w, 404, nil)
							return
						}
						_, _ = io.WriteString(w, test.generation)
						return
					}
					_, _ = fmt.Fprintf(w, "data: {\"id\":\"gen-1\",\"model\":%q,\"choices\":[{\"delta\":{\"content\":%q}}]}\n\n", test.model, strings.Repeat("x", text))
					w.(http.Flusher).Flush()
					close(sent)
					<-r.Context().Done()
				})
			a.openRouter = true
			stopAfter(a, sent)
			eventually(t, func() bool { return usedBy("u1").Requests == 1 }, "counted")
			assert.InDelta(t, test.want, usedBy("u1").Cost, 0.0001)
		})
	}
}

func TestReadModel(t *testing.T) {
	m := readModel(json.RawMessage(`{"id":"a","name":"A","context_length":1000,"supported_parameters":["tools","reasoning"],"architecture":{"input_modalities":["image"]},"pricing":{"prompt":"0.000001","completion":"0.000002","input_cache_read":"0.0000001"}}`))
	assert.Equal(t, price{prompt: 1e-6, cached: 1e-7, completion: 2e-6, known: true}, m.price)
	assert.True(t, m.Vision && m.Reasoning && m.usable())
	assert.Equal(t, 1000, m.ContextLength)
	// Numbers as prices are in other units (Chutes: per million), and nothing odd drops the model.
	m = readModel(json.RawMessage(`{"id":"b","name":7,"context_length":"8k","top_provider":null,"supported_parameters":{},"architecture":"x","pricing":{"prompt":0.04,"completion":0.146}}`))
	assert.Equal(t, providerModel{ID: "b"}, m)
	assert.True(t, m.usable())
	assert.Empty(t, readModel(json.RawMessage(`"text"`)).ID)
}

// fakeGrafana has the parts of Grafana's API the store uses.
type fakeGrafana struct {
	mu        sync.Mutex
	version   int
	data      map[string]string
	conflicts int
	// lost is how many answers to a save get lost.
	lost int
	org  int
}

func (g *fakeGrafana) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	g.mu.Lock()
	defer g.mu.Unlock()
	storage := "/apis/userstorage.grafana.app/v0alpha1/namespaces/default/user-storage"
	if g.org > 1 {
		storage = strings.Replace(storage, "default", "org-"+strconv.Itoa(g.org), 1)
	}
	reply := func() {
		o := storageObject{Metadata: storageMetadata{Name: pluginID + ":sa9", ResourceVersion: strconv.Itoa(g.version)}}
		o.Spec.Data = g.data
		if r.Method != http.MethodGet && g.lost > 0 {
			g.lost--
			writeJSON(w, 504, nil)
			return
		}
		writeJSON(w, 200, o)
	}
	var in storageObject
	if r.Method != http.MethodGet {
		_ = json.NewDecoder(r.Body).Decode(&in)
	}
	switch {
	case r.Header.Get("Authorization") != "Bearer secret":
		writeJSON(w, 401, map[string]string{"message": "Unauthorized"})
	case r.URL.Path == "/api/user":
		writeJSON(w, 200, map[string]any{"uid": "service-account:7", "orgId": max(g.org, 1)})
	case r.URL.Path == "/api/serviceaccounts/7":
		writeJSON(w, 200, map[string]string{"uid": "sa9"})
	case r.Method == http.MethodPost && r.URL.Path == storage:
		if g.version > 0 {
			writeJSON(w, 409, map[string]string{"message": "exists"})
			return
		}
		g.version, g.data = 1, in.Spec.Data
		reply()
	case r.URL.Path != storage+"/"+pluginID+":sa9":
		writeJSON(w, 403, map[string]string{"message": "forbidden " + r.URL.Path})
	case r.Method == http.MethodPut:
		if g.conflicts > 0 || in.Metadata.ResourceVersion != strconv.Itoa(g.version) {
			g.conflicts--
			writeJSON(w, 409, map[string]string{"message": "modified"})
			return
		}
		g.version, g.data = g.version+1, in.Spec.Data
		reply()
	case g.version == 0:
		writeJSON(w, 404, map[string]string{"message": "not found"})
	default:
		reply()
	}
}

func TestGrafanaStore(t *testing.T) {
	g := &fakeGrafana{}
	srv := httptest.NewServer(g)
	defer srv.Close()
	newStore := func() *grafanaStore {
		return &grafanaStore{url: srv.URL, token: "secret", org: 1, client: srv.Client()}
	}
	ctx := context.Background()
	s := newStore()
	got, err := s.load(ctx, "2026-12")
	require.NoError(t, err)
	assert.Empty(t, got)

	// Several replicas save at the same time and none loses anything.
	var wg sync.WaitGroup
	for i := range 4 {
		wg.Go(func() {
			_, err := newStore().add(ctx, usageBatch{strconv.Itoa(i), 1, "2026-12", map[string]Usage{"u1": {Cost: 1, Tokens: 5, Requests: 1}}})
			assert.NoError(t, err)
		})
	}
	wg.Wait()
	got, err = s.load(ctx, "2026-12")
	require.NoError(t, err)
	assert.Equal(t, Usage{Cost: 4, Tokens: 20, Requests: 4}, got["u1"])

	for i, m := range []string{"2027-01", "2027-02"} {
		_, err = s.add(ctx, usageBatch{"w", int64(i + 1), m, map[string]Usage{"u1": {Cost: 1}}})
		require.NoError(t, err)
	}
	assert.Contains(t, g.data, "usage-1-2027-01")
	assert.Contains(t, g.data, "usage-1-2027-02")
	assert.NotContains(t, g.data, "usage-1-2026-12", "old months are dropped")

	// Saved, but the answer got lost: trying again doesn't count it twice.
	g.lost = 2
	b := usageBatch{"w", 3, "2027-02", map[string]Usage{"u1": {Cost: 1}}}
	for range 2 {
		_, err = s.add(ctx, b)
	}
	require.NoError(t, err)
	got, err = s.add(ctx, usageBatch{"w", 4, "2027-02", map[string]Usage{"u1": {Cost: 1}}})
	require.Error(t, err)
	assert.Nil(t, got)
	got, err = s.load(ctx, "2027-02")
	require.NoError(t, err)
	assert.Equal(t, 3.0, got["u1"].Cost)

	// The service account's organization keeps the others' usage too, apart from its own.
	other := newStore()
	other.org = 2
	got, err = other.add(ctx, usageBatch{"x", 1, "2027-02", map[string]Usage{"u1": {Cost: 9}}})
	require.NoError(t, err)
	assert.Equal(t, 9.0, got["u1"].Cost)
	elsewhere := httptest.NewServer(&fakeGrafana{org: 3})
	defer elsewhere.Close()
	_, err = (&grafanaStore{url: elsewhere.URL, token: "secret", org: 1, client: srv.Client()}).load(ctx, "2027-02")
	assert.NoError(t, err)

	s.token = "wrong"
	_, err = s.load(ctx, "2027-02")
	assert.ErrorContains(t, err, "401")
}

func TestChatEnforcesTheLimit(t *testing.T) {
	var mu sync.Mutex
	asked := 0
	release := make(chan struct{})
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/models") {
			_, _ = io.WriteString(w, `{"data":[{"id":"m","pricing":{"prompt":"0.001","completion":"0.01"}}]}`)
			return
		}
		mu.Lock()
		asked++
		mu.Unlock()
		b, _ := io.ReadAll(r.Body)
		if bytes.Contains(b, []byte("hang")) {
			_, _ = fmt.Fprintf(w, "data: {\"choices\":[{\"delta\":{\"content\":%q}}]}\n\n", strings.Repeat("x", 4000))
			w.(http.Flusher).Flush()
			<-release
			return
		}
		_, _ = io.WriteString(w, "data: {\"choices\":[{\"delta\":{\"content\":\"hi\"}}]}\n\ndata: {\"usage\":{\"prompt_tokens\":10,\"completion_tokens\":5,\"cost\":0.75}}\n\ndata: [DONE]\n\n")
	}))
	defer provider.Close()
	defer close(release)
	trackersMu.Lock()
	clear(trackers)
	trackersMu.Unlock()
	a := newTestApp(t, `{"providerUrl":"`+provider.URL+`","models":[{"id":"m"}],"limits":{"default":1,"users":[{"login":"vip"},{"login":"blocked","limit":0}]}}`, "k")
	const hello = `{"messages":[{"role":"user","content":"hello"}]}`
	ask := func(login string) *httptest.ResponseRecorder {
		return call(t, a, http.MethodPost, "/chat/completions", hello, &backend.User{Login: login, Role: "Viewer"})
	}
	assert.Equal(t, 200, ask("al").Code)
	assert.Equal(t, 200, ask("al").Code)
	rec := ask("al")
	assert.Equal(t, http.StatusPaymentRequired, rec.Code)
	assert.Contains(t, rec.Body.String(), "monthly limit for the assistant ($1.00)")
	assert.Equal(t, 2, asked, "the provider isn't asked over the limit")
	assert.Equal(t, http.StatusPaymentRequired, ask("blocked").Code)
	for range 4 {
		assert.Equal(t, 200, ask("vip").Code)
	}

	var own usageStatus
	require.NoError(t, json.Unmarshal(call(t, a, http.MethodGet, "/usage", "", &backend.User{Login: "al"}).Body.Bytes(), &own))
	assert.Equal(t, 1.5, own.Used)
	assert.Equal(t, 1.0, *own.Limit)

	assert.Equal(t, http.StatusForbidden, call(t, a, http.MethodGet, "/usage/all", "", &backend.User{Login: "al", Role: "Editor"}).Code)
	var all struct {
		Users    []userUsage `json:"users"`
		NotSaved string      `json:"notSaved"`
		Unpriced []string    `json:"unpriced"`
	}
	require.NoError(t, json.Unmarshal(call(t, a, http.MethodGet, "/usage/all", "", &backend.User{Login: "x", Role: "Admin"}).Body.Bytes(), &all))
	assert.Equal(t, "vip", all.Users[0].Login)
	assert.NotEmpty(t, all.NotSaved, "says that a restart loses the numbers")
	assert.Empty(t, all.Unpriced)
	r := signedIn("boss", "")
	for token, want := range map[string]string{r.Header.Get("X-Grafana-Id"): `"noIDs":false`, "": `"noIDs":true`} {
		r.Header.Set("X-Grafana-Id", token)
		w := httptest.NewRecorder()
		a.handleAllUsage(w, r.WithContext(backend.WithUser(context.Background(), &backend.User{Login: "x", Role: "Admin"})))
		assert.Contains(t, w.Body.String(), want)
	}

	// Stopping an answer before the provider reports its cost doesn't make it free.
	ctx, cancel := context.WithCancel(backend.WithUser(context.Background(), &backend.User{Login: "sly"}))
	req := httptest.NewRequest(http.MethodPost, "/chat/completions", strings.NewReader(`{"messages":[{"role":"user","content":"hang"}]}`)).WithContext(ctx)
	w := httptest.NewRecorder()
	finished := make(chan struct{})
	go func() { a.handleChat(w, req); close(finished) }()
	time.Sleep(100 * time.Millisecond)
	cancel()
	<-finished
	spentBy := func(login string) float64 {
		var u usageStatus
		require.NoError(t, json.Unmarshal(call(t, a, http.MethodGet, "/usage", "", &backend.User{Login: login}).Body.Bytes(), &u))
		return u.Used
	}
	eventually(t, func() bool { return spentBy("sly") >= 10 }, "1000 tokens at $0.01")
	assert.Equal(t, http.StatusPaymentRequired, ask("sly").Code)
}

func TestLimitedUsersOnlyGetModelsWithAKnownCost(t *testing.T) {
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/models") {
			_, _ = io.WriteString(w, `{"data":[{"id":"free","pricing":{"prompt":"0","completion":"0"}},{"id":"mystery"},{"id":"rec"},{"id":"set"}]}`)
			return
		}
		_, _ = io.WriteString(w, "data: {\"usage\":{\"prompt_tokens\":1000,\"completion_tokens\":1000}}\n\n")
	}))
	defer provider.Close()
	trackersMu.Lock()
	clear(trackers)
	trackersMu.Unlock()
	a := newTestApp(t, `{"providerUrl":"`+provider.URL+`","models":[{"id":"rec","label":"Rec"},{"id":"set","promptPrice":100,"completionPrice":900}],"limits":{"default":1,"users":[{"login":"vip"},{"login":"none","limit":0}]}}`, "k")
	ask := func(login, model string) *httptest.ResponseRecorder {
		return call(t, a, http.MethodPost, "/chat/completions", `{"model":"`+model+`","messages":[{"role":"user","content":"x"}]}`, &backend.User{Login: login})
	}
	assert.Equal(t, 200, ask("al", "free").Code)
	for _, m := range []string{"mystery", "rec"} {
		rec := ask("al", m)
		assert.Equal(t, 400, rec.Code)
		assert.Contains(t, rec.Body.String(), "unknown_cost")
		assert.Equal(t, 200, ask("vip", m).Code, "no limit, no need to know")
	}
	assert.Contains(t, ask("none", "mystery").Body.String(), "hasn't given you access")
	assert.Equal(t, 200, ask("al", "set").Code)
	assert.Equal(t, http.StatusPaymentRequired, ask("al", "set").Code, "$1 at the admin's price")

	ids := func(login string) (out []string) {
		var res struct{ Models []modelInfo }
		require.NoError(t, json.Unmarshal(call(t, a, http.MethodGet, "/models", "", &backend.User{Login: login}).Body.Bytes(), &res))
		for _, m := range res.Models {
			out = append(out, m.ID)
		}
		return out
	}
	assert.Equal(t, []string{"rec", "set", "free"}, ids("al"))
	assert.Equal(t, []string{"rec", "set", "free", "mystery"}, ids("vip"))
	assert.Contains(t, call(t, a, http.MethodGet, "/usage/all", "", &backend.User{Login: "x", Role: "Admin"}).Body.String(), `"unpriced":["Rec"]`)
}
