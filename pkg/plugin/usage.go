package plugin

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"maps"
	"net/http"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/grafana/grafana-plugin-sdk-go/backend"
	"github.com/grafana/grafana-plugin-sdk-go/backend/log"
)

const (
	// How often the saved usage is read again, for other Grafana replicas' requests.
	usageRefresh = 30 * time.Second
	// How long to wait before trying the storage again after it failed.
	usageRetry = 10 * time.Second
	// A slow storage must not hold up answers for long.
	usageTimeout = 5 * time.Second
	// How many answers a user with a limit can get at the same time. Their cost
	// is known only at the end, so this is how far over the limit they can go.
	maxRunning = 3
)

var (
	errLimitReached = errors.New("limit reached")
	// The answers still being written may use up the rest of the limit.
	errLimitBusy = errors.New("limit may be used up by running answers")
)

// userID identifies a user by the permanent ID, or by login when it isn't known.
type userID struct{ UID, Login string }

func (u userID) key() string {
	if u.UID != "" {
		return u.UID
	}
	return loginKey(u.Login)
}

func loginKey(login string) string { return "login:" + login }

// identify returns who sent the request. Users can change their login
// themselves, even to a colleague's email, so what counts is the permanent ID.
// Grafana puts it in a token it adds to each request, replacing any the browser
// sent. A server whose signing key can't be read (its secret_key was changed)
// sends none, and then the login has to do; admins are told (see noIDs).
func identify(r *http.Request, user *backend.User) userID {
	return userID{UID: tokenUID(r.Header.Get(backend.GrafanaUserSignInTokenHeaderName)), Login: user.Login}
}

func tokenUID(token string) string {
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		return ""
	}
	payload, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return ""
	}
	var claims struct {
		Identifier string `json:"identifier"`
	}
	_ = json.Unmarshal(payload, &claims)
	return claims.Identifier
}

// usageBatch is usage to be saved together. Its writer and number tell whether
// it was saved already, when Grafana's answer to an earlier try got lost.
type usageBatch struct {
	writer string
	number int64
	month  string
	usage  map[string]Usage
}

// usageStore keeps the usage of each month.
type usageStore interface {
	load(ctx context.Context, month string) (map[string]Usage, error)
	// add adds to the saved usage, once per batch, and returns the month's result.
	add(ctx context.Context, b usageBatch) (map[string]Usage, error)
}

// usageTracker counts the usage of one organization. It outlives the App,
// which Grafana makes anew whenever the settings are saved.
type usageTracker struct {
	mu    sync.Mutex
	store usageStore
	now   func() time.Time

	month string
	// This month's usage is what the store has, plus the queued batches, plus unsaved.
	saved, unsaved map[string]Usage
	// queue holds the batches being saved, in order. A batch doesn't change
	// any more, so it can be sent again.
	queue   []usageBatch
	writer  string
	batches int64
	// running is an estimate for the requests being answered.
	running map[string]Usage

	nextLoad time.Time
	// loading is closed when the read in progress ends; nil if there is none.
	loading          chan struct{}
	saving, retrying bool
	err              error
}

var (
	trackersMu sync.Mutex
	trackers   = map[int64]*usageTracker{}
)

// trackerFor returns the organization's tracker, saving through the
// credentials Grafana gives the plugin with each request.
func trackerFor(ctx context.Context) *usageTracker {
	p := backend.PluginConfigFromContext(ctx)
	trackersMu.Lock()
	t := trackers[p.OrgID]
	if t == nil {
		t = newUsageTracker(nil)
		trackers[p.OrgID] = t
	}
	trackersMu.Unlock()
	t.connect(storeFromContext(ctx, p.OrgID))
	return t
}

func newUsageTracker(s usageStore) *usageTracker {
	return &usageTracker{store: s, now: time.Now, writer: rand.Text(), saved: map[string]Usage{}, unsaved: map[string]Usage{}, running: map[string]Usage{}}
}

// connect sets the store once there is one, and again if its credentials changed.
func (t *usageTracker) connect(s *grafanaStore) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if s == nil {
		return
	}
	if old, ok := t.store.(*grafanaStore); t.store == nil || (ok && !old.same(s)) {
		t.store, t.nextLoad = s, time.Time{}
	}
}

// startMonth begins a new month's count. Callers hold the lock.
func (t *usageTracker) startMonth() {
	month := monthOf(t.now())
	if t.month == month {
		return
	}
	if t.store != nil {
		t.enqueue()
	}
	t.month, t.nextLoad = month, time.Time{}
	t.saved, t.unsaved = map[string]Usage{}, map[string]Usage{}
}

// enqueue makes a batch of the unsaved usage. Callers hold the lock.
func (t *usageTracker) enqueue() {
	if len(t.unsaved) == 0 {
		return
	}
	t.batches++
	t.queue = append(t.queue, usageBatch{t.writer, t.batches, t.month, t.unsaved})
	t.unsaved = map[string]Usage{}
}

// refresh reads the saved usage when it's due. Everyone waits for the first
// read of a month; later ones happen in the background.
func (t *usageTracker) refresh(ctx context.Context) {
	t.mu.Lock()
	t.startMonth()
	first := t.nextLoad.IsZero()
	if running := t.loading; running != nil {
		t.mu.Unlock()
		if first {
			select {
			case <-running:
			case <-ctx.Done():
			}
		}
		return
	}
	// A queued batch may be in the store already, and would count twice.
	if t.store == nil || len(t.queue) > 0 || t.now().Before(t.nextLoad) {
		t.mu.Unlock()
		return
	}
	finished := make(chan struct{})
	t.loading = finished
	store, month := t.store, t.month
	t.mu.Unlock()
	read := func() {
		ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), usageTimeout)
		defer cancel()
		saved, err := store.load(ctx, month)
		t.mu.Lock()
		t.loading = nil
		t.result(month, saved, err)
		t.mu.Unlock()
		close(finished)
		// Whatever finished meanwhile waited for this.
		t.save()
	}
	if first {
		read()
	} else {
		go read()
	}
}

// result takes over what the store answered. Callers hold the lock.
func (t *usageTracker) result(month string, saved map[string]Usage, err error) {
	if err != nil {
		if t.err == nil {
			log.DefaultLogger.Error("Assistant usage can't be saved; limits count from the last start", "error", err)
		}
		t.err = err
		if month == t.month {
			t.nextLoad = t.now().Add(usageRetry)
		}
		return
	}
	t.err = nil
	if month == t.month {
		t.saved, t.nextLoad = saved, t.now().Add(usageRefresh)
	}
}

// used returns the user's usage this month.
func (t *usageTracker) used(ctx context.Context, u userID) Usage {
	t.refresh(ctx)
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.sum(u)
}

func (t *usageTracker) sum(u userID) Usage {
	key := u.key()
	total := t.saved[key].plus(t.unsaved[key])
	for _, b := range t.queue {
		if b.month == t.month {
			total = total.plus(b.usage[key])
		}
	}
	return total
}

// begin checks the limit and reserves an estimate while a request is
// answered. `end` takes the real usage.
func (t *usageTracker) begin(ctx context.Context, u userID, limit *float64, estimate Usage) (end func(Usage), err error) {
	t.refresh(ctx)
	t.mu.Lock()
	defer t.mu.Unlock()
	key := u.key()
	if limit != nil {
		used, running := t.sum(u).Cost, t.running[key]
		if used >= *limit {
			return nil, errLimitReached
		}
		if running.Requests >= maxRunning || used+running.Cost >= *limit {
			return nil, errLimitBusy
		}
	}
	estimate.Requests = 1
	t.running[key] = t.running[key].plus(estimate)
	var once sync.Once
	return func(real Usage) {
		once.Do(func() { t.end(u, estimate, real) })
	}, nil
}

func (t *usageTracker) end(u userID, estimate, used Usage) {
	t.mu.Lock()
	key := u.key()
	if left := t.running[key].minus(estimate); left.Requests <= 0 {
		delete(t.running, key)
	} else {
		t.running[key] = left
	}
	if !used.empty() {
		t.startMonth()
		used.Login = u.Login
		t.unsaved[key] = t.unsaved[key].plus(used)
	}
	t.mu.Unlock()
	t.save()
}

// save writes the usage in the background, one batch at a time. A batch that
// fails is sent again until it's saved.
func (t *usageTracker) save() {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.store == nil || t.loading != nil || t.saving || t.retrying {
		return
	}
	if len(t.queue) == 0 {
		t.enqueue()
	}
	if len(t.queue) == 0 {
		return
	}
	store, batch := t.store, t.queue[0]
	t.saving = true
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), usageTimeout)
		defer cancel()
		saved, err := store.add(ctx, batch)
		t.mu.Lock()
		t.saving = false
		t.result(batch.month, saved, err)
		if err == nil {
			t.queue = t.queue[1:]
		} else {
			t.retrying = true
			time.AfterFunc(usageRetry, func() {
				t.mu.Lock()
				t.retrying = false
				t.mu.Unlock()
				t.save()
			})
		}
		t.mu.Unlock()
		t.save()
	}()
}

// userUsage is one row of the admin's overview.
type userUsage struct {
	UID string `json:"uid,omitempty"`
	Usage
}

// all returns everyone's usage this month, and why it isn't saved, if so.
func (t *usageTracker) all(ctx context.Context) ([]userUsage, string) {
	t.refresh(ctx)
	t.mu.Lock()
	defer t.mu.Unlock()
	total := maps.Clone(t.saved)
	add := func(some map[string]Usage) {
		for k, u := range some {
			total[k] = total[k].plus(u)
		}
	}
	for _, b := range t.queue {
		if b.month == t.month {
			add(b.usage)
		}
	}
	add(t.unsaved)
	out := make([]userUsage, 0, len(total))
	for k, u := range total {
		row := userUsage{UID: k, Usage: u}
		if k == loginKey(u.Login) {
			row.UID = ""
		}
		out = append(out, row)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Cost != out[j].Cost {
			return out[i].Cost > out[j].Cost
		}
		if out[i].Tokens != out[j].Tokens {
			return out[i].Tokens > out[j].Tokens
		}
		return out[i].Login < out[j].Login
	})
	switch {
	case t.store == nil:
		return out, "Grafana gives the plugin no service account. Turn on managed_service_accounts_enabled under [auth] and the externalServiceAccounts feature toggle."
	case t.err != nil:
		return out, t.err.Error()
	}
	return out, ""
}

func (a *App) handleOwnUsage(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, a.ownUsage(r))
}

// usageStatus is what a user sees about their own usage.
type usageStatus struct {
	Month    string    `json:"month"`
	Limit    *float64  `json:"limit"`
	Used     float64   `json:"used"`
	Usage    Usage     `json:"usage"`
	ResetsAt time.Time `json:"resetsAt"`
}

func (a *App) ownUsage(r *http.Request) usageStatus {
	ctx, now := r.Context(), time.Now()
	l := a.settings.Limits
	out := usageStatus{Month: monthOf(now), ResetsAt: nextMonth(now)}
	user := backend.UserFromContext(ctx)
	if user == nil || user.Login == "" {
		return out
	}
	id := identify(r, user)
	out.Usage = trackerFor(ctx).used(ctx, id)
	out.Limit, out.Used = l.forUser(id), out.Usage.Cost
	return out
}

func (a *App) handleAllUsage(w http.ResponseWriter, r *http.Request) {
	if !isAdmin(r.Context()) {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Only admins can see everyone's usage."})
		return
	}
	users, notSaved := trackerFor(r.Context()).all(r.Context())
	now := time.Now()
	writeJSON(w, http.StatusOK, map[string]any{
		"month":    monthOf(now),
		"resetsAt": nextMonth(now),
		"users":    users,
		"notSaved": notSaved,
		"unpriced": a.unpriced(r.Context()),
		// Users are told apart by login only, so renaming gets around a limit.
		"noIDs": identify(r, backend.UserFromContext(r.Context())).UID == "",
	})
}

// handleLimits answers the @grafana/assistant SDK: limit 0 means none there.
func (a *App) handleLimits(w http.ResponseWriter, r *http.Request) {
	u := a.ownUsage(r)
	data := map[string]any{"total": u.Used, "limit": 0, "month": u.Month}
	switch {
	case u.Limit != nil && *u.Limit > 0:
		data["limit"] = *u.Limit
	case u.Limit != nil:
		data["total"], data["limit"] = 1, 1
	}
	writeJSON(w, http.StatusOK, map[string]any{"status": "success", "data": data})
}
