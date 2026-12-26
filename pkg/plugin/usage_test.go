package plugin

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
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
	assert.Nil(t, Limits{}.forUser(userID{UID: "u1"}))
}

func TestLimitMessage(t *testing.T) {
	december := time.Date(2026, 12, 26, 23, 0, 0, 0, time.UTC)
	assert.Contains(t, limitMessage(5, december), "($5.00). It starts over on January 1.")
	assert.Contains(t, limitMessage(0, december), "hasn't given you access")
}

func TestMeter(t *testing.T) {
	estimate := Usage{Tokens: 100, Requests: 1}
	p := price{prompt: 0.01, completion: 0.1}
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
	mu    sync.Mutex
	data  map[string]map[string]Usage
	uids  map[string]string
	fail  error
	saves int
}

func (s *memoryStore) load(_ context.Context, month string) (map[string]Usage, error) {
	return s.add(context.Background(), month, nil)
}

func (s *memoryStore) add(_ context.Context, month string, d map[string]Usage) (map[string]Usage, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.fail != nil {
		return nil, s.fail
	}
	if d != nil {
		s.saves++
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

func (s *memoryStore) userUID(_ context.Context, login string) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.uids[login], s.fail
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
		done, ok := tr.begin(ctx, alice, num(1), Usage{})
		if ok {
			done(Usage{Cost: cost, Tokens: 10, Requests: 1})
			done(Usage{Cost: 100})
		}
		return ok
	}
	assert.True(t, use(0.6))
	assert.True(t, use(0.6), "still under the limit when it started")
	assert.False(t, use(0.6))
	assert.InDelta(t, 1.2, tr.used(ctx, alice).Cost, 1e-9)
	assert.Zero(t, tr.used(ctx, userID{UID: "u2", Login: "bob"}).Cost)
	month := monthOf(time.Now())
	eventually(t, func() bool { return store.of(month, "u1").Requests == 2 }, "saved once each")

	// A restarted Grafana goes on from what was saved.
	_, ok := newUsageTracker(store).begin(ctx, alice, num(1), Usage{})
	assert.False(t, ok)
}

func TestTrackerReservesRunningRequests(t *testing.T) {
	tr := newUsageTracker(&memoryStore{})
	u := userID{UID: "u1", Login: "a"}
	started := 0
	var finish []func(Usage)
	for range 10 {
		if done, ok := tr.begin(context.Background(), u, num(1), Usage{Cost: 0.5, Requests: 1}); ok {
			started++
			finish = append(finish, done)
		}
	}
	assert.Equal(t, 2, started)
	for _, done := range finish {
		done(Usage{})
	}
	_, ok := tr.begin(context.Background(), u, num(1), Usage{})
	assert.True(t, ok, "requests that failed cost nothing")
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
	_, ok := tr.begin(context.Background(), u, num(1), Usage{})
	assert.False(t, ok)
	eventually(t, func() bool { return store.of("2026-12", "u1").Cost == 2 }, "December saved")
	mu.Lock()
	now = now.Add(2 * time.Minute)
	mu.Unlock()
	_, ok = tr.begin(context.Background(), u, num(1), Usage{})
	assert.True(t, ok)
	assert.Equal(t, 2.0, store.of("2026-12", "u1").Cost)
}

func TestTrackerWhenStorageFails(t *testing.T) {
	store := &memoryStore{fail: errors.New("down")}
	tr := newUsageTracker(store)
	u := userID{UID: "u1", Login: "a"}
	done, ok := tr.begin(context.Background(), u, num(1), Usage{})
	require.True(t, ok, "answers don't stop because the storage does")
	done(Usage{Cost: 2, Requests: 1})
	_, ok = tr.begin(context.Background(), u, num(1), Usage{})
	assert.False(t, ok, "but it still counts")
	rows, problem := tr.all(context.Background())
	assert.Equal(t, "down", problem)
	assert.Len(t, rows, 1)

	store.mu.Lock()
	store.fail = nil
	store.mu.Unlock()
	tr.mu.Lock()
	tr.retrying = false
	tr.mu.Unlock()
	eventually(t, func() bool { tr.save(); return store.of(monthOf(time.Now()), "u1").Cost == 2 }, "saved once it's back")
}

func TestTrackerKeepsWhatWasCountedBeforeTheIDWasKnown(t *testing.T) {
	store := &memoryStore{uids: map[string]string{"a": "u1"}, fail: errors.New("down")}
	tr := newUsageTracker(store)
	id := tr.identify(context.Background(), "a")
	assert.Equal(t, userID{Login: "a"}, id)
	done, _ := tr.begin(context.Background(), id, nil, Usage{})
	done(Usage{Cost: 2, Requests: 1})
	store.mu.Lock()
	store.fail = nil
	store.mu.Unlock()
	tr.now = func() time.Time { return time.Now().Add(usageRetry + time.Second) }
	id = tr.identify(context.Background(), "a")
	assert.Equal(t, "u1", id.UID)
	assert.Equal(t, 2.0, tr.used(context.Background(), id).Cost)
}

// fakeGrafana has the parts of Grafana's API the store uses.
type fakeGrafana struct {
	mu        sync.Mutex
	version   int
	data      map[string]string
	conflicts int
}

func (g *fakeGrafana) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	g.mu.Lock()
	defer g.mu.Unlock()
	const storage = "/apis/userstorage.grafana.app/v0alpha1/namespaces/default/user-storage"
	reply := func() {
		o := storageObject{Metadata: storageMetadata{Name: pluginID + ":sa9", ResourceVersion: strconv.Itoa(g.version)}}
		o.Spec.Data = g.data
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
		writeJSON(w, 200, map[string]string{"uid": "service-account:7"})
	case r.URL.Path == "/api/serviceaccounts/7":
		writeJSON(w, 200, map[string]string{"uid": "sa9"})
	case r.URL.Path == "/api/users/lookup":
		if login := r.URL.Query().Get("loginOrEmail"); login == "ghost" {
			writeJSON(w, 404, map[string]string{"message": "user not found"})
		} else {
			writeJSON(w, 200, map[string]string{"uid": "uid-" + login})
		}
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
		return &grafanaStore{url: srv.URL, token: "secret", namespace: "default", client: srv.Client()}
	}
	ctx := context.Background()
	s := newStore()
	got, err := s.load(ctx, "2026-12")
	require.NoError(t, err)
	assert.Empty(t, got)

	// Several replicas save at the same time and none loses anything.
	var wg sync.WaitGroup
	for range 4 {
		wg.Go(func() {
			_, err := newStore().add(ctx, "2026-12", map[string]Usage{"u1": {Cost: 1, Tokens: 5, Requests: 1}})
			assert.NoError(t, err)
		})
	}
	wg.Wait()
	got, err = s.load(ctx, "2026-12")
	require.NoError(t, err)
	assert.Equal(t, Usage{Cost: 4, Tokens: 20, Requests: 4}, got["u1"])

	for _, m := range []string{"2027-01", "2027-02"} {
		_, err = s.add(ctx, m, map[string]Usage{"u1": {Cost: 1}})
		require.NoError(t, err)
	}
	assert.Len(t, g.data, 2, "old months are dropped")
	assert.NotContains(t, g.data, "usage-2026-12")

	uid, err := s.userUID(ctx, "alice")
	require.NoError(t, err)
	assert.Equal(t, "uid-alice", uid)
	uid, err = s.userUID(ctx, "ghost")
	require.NoError(t, err)
	assert.Empty(t, uid)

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

	// Stopping an answer before the provider reports its cost doesn't make it free.
	ctx, cancel := context.WithCancel(backend.WithUser(context.Background(), &backend.User{Login: "sly"}))
	req := httptest.NewRequest(http.MethodPost, "/chat/completions", strings.NewReader(`{"messages":[{"role":"user","content":"hang"}]}`)).WithContext(ctx)
	w := httptest.NewRecorder()
	finished := make(chan struct{})
	go func() { a.handleChat(w, req); close(finished) }()
	time.Sleep(100 * time.Millisecond)
	cancel()
	<-finished
	usedBy := func(login string) float64 {
		var u usageStatus
		require.NoError(t, json.Unmarshal(call(t, a, http.MethodGet, "/usage", "", &backend.User{Login: login}).Body.Bytes(), &u))
		return u.Used
	}
	eventually(t, func() bool { return usedBy("sly") >= 10 }, "1000 tokens at $0.01")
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
