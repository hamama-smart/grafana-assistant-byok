package plugin

import (
	"context"
	"maps"
	"net/http"
	"sort"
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

// usageStore keeps the usage of each month.
type usageStore interface {
	load(ctx context.Context, month string) (map[string]Usage, error)
	// add adds to the saved usage and returns the result.
	add(ctx context.Context, month string, d map[string]Usage) (map[string]Usage, error)
	// userUID returns a user's permanent ID ("" if there is no such user).
	userUID(ctx context.Context, login string) (string, error)
}

// usageTracker counts the usage of one organization. It outlives the App,
// which Grafana makes anew whenever the settings are saved.
type usageTracker struct {
	mu    sync.Mutex
	store usageStore
	now   func() time.Time

	month string
	// saved is what the store has; unsaved comes on top of it.
	saved, unsaved map[string]Usage
	// running is an estimate for the requests being answered.
	running  map[string]Usage
	nextLoad time.Time
	loading  bool
	// saving is what is being written now, nil if nothing.
	saving   map[string]Usage
	retrying bool
	err      error

	uids map[string]knownUID
}

type knownUID struct {
	uid   string
	until time.Time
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
	t.connect(storeFromContext(ctx, p))
	return t
}

func newUsageTracker(s usageStore) *usageTracker {
	return &usageTracker{store: s, now: time.Now, saved: map[string]Usage{}, unsaved: map[string]Usage{}, running: map[string]Usage{}, uids: map[string]knownUID{}}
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

// identify finds the user's permanent ID.
func (t *usageTracker) identify(ctx context.Context, login string) userID {
	t.mu.Lock()
	store, known, now := t.store, t.uids[login], t.now()
	t.mu.Unlock()
	if store == nil || now.Before(known.until) {
		return userID{UID: known.uid, Login: login}
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), usageTimeout)
	defer cancel()
	uid, err := store.userUID(ctx, login)
	next := knownUID{uid: uid, until: now.Add(5 * time.Minute)}
	if err != nil {
		log.DefaultLogger.Warn("Couldn't look up a user for the usage limits", "error", err)
		// Better the last known ID than a fresh start.
		next = knownUID{uid: known.uid, until: now.Add(usageRetry)}
	}
	t.mu.Lock()
	t.uids[login] = next
	t.mu.Unlock()
	return userID{UID: next.uid, Login: login}
}

// startMonth begins a new month's count. Callers hold the lock.
func (t *usageTracker) startMonth() {
	month := monthOf(t.now())
	if t.month == month {
		return
	}
	rest := without(t.unsaved, t.saving)
	if len(rest) > 0 && t.store != nil {
		store, old := t.store, t.month
		go func() {
			ctx, cancel := context.WithTimeout(context.Background(), usageTimeout)
			defer cancel()
			if _, err := store.add(ctx, old, rest); err != nil {
				log.DefaultLogger.Warn("Couldn't save last month's usage", "error", err)
			}
		}()
	}
	t.month, t.nextLoad = month, time.Time{}
	t.saved, t.unsaved = map[string]Usage{}, map[string]Usage{}
}

// refresh reads the saved usage when it's due. It waits for the first read of
// a month; later ones happen in the background.
func (t *usageTracker) refresh(ctx context.Context) {
	t.mu.Lock()
	t.startMonth()
	if t.store == nil || t.loading || t.saving != nil || t.now().Before(t.nextLoad) {
		t.mu.Unlock()
		return
	}
	first := t.nextLoad.IsZero()
	t.loading = true
	store, month := t.store, t.month
	t.mu.Unlock()
	read := func() {
		ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), usageTimeout)
		defer cancel()
		saved, err := store.load(ctx, month)
		t.mu.Lock()
		t.loading = false
		t.result(month, saved, err)
		t.mu.Unlock()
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
	if month != t.month {
		return
	}
	if err != nil {
		if t.err == nil {
			log.DefaultLogger.Error("Assistant usage can't be saved; limits count from the last start", "error", err)
		}
		t.err, t.nextLoad = err, t.now().Add(usageRetry)
		return
	}
	t.err, t.saved, t.nextLoad = nil, saved, t.now().Add(usageRefresh)
}

// used returns the user's usage this month.
func (t *usageTracker) used(ctx context.Context, u userID) Usage {
	t.refresh(ctx)
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.sum(u)
}

func (t *usageTracker) sum(u userID) Usage {
	keys := []string{u.key()}
	if u.UID != "" {
		// Counted before the ID was known.
		keys = append(keys, loginKey(u.Login))
	}
	var total Usage
	for _, k := range keys {
		total = total.plus(t.saved[k]).plus(t.unsaved[k])
	}
	return total
}

// begin checks the limit and reserves an estimate while a request is
// answered, so requests sent side by side can't all slip under the limit.
// `end` takes the real usage.
func (t *usageTracker) begin(ctx context.Context, u userID, limit *float64, unit string, estimate Usage) (end func(Usage), ok bool) {
	t.refresh(ctx)
	t.mu.Lock()
	defer t.mu.Unlock()
	if limit != nil && t.sum(u).plus(t.running[u.key()]).in(unit) >= *limit {
		return nil, false
	}
	key := u.key()
	t.running[key] = t.running[key].plus(estimate)
	var once sync.Once
	return func(real Usage) {
		once.Do(func() { t.end(u, estimate, real) })
	}, true
}

func (t *usageTracker) end(u userID, estimate, used Usage) {
	t.mu.Lock()
	key := u.key()
	if left := t.running[key].minus(estimate); left.empty() {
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

// save writes the unsaved usage in the background, one write at a time.
func (t *usageTracker) save() {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.store == nil || t.loading || t.saving != nil || t.retrying || len(t.unsaved) == 0 {
		return
	}
	store, month, batch := t.store, t.month, maps.Clone(t.unsaved)
	t.saving = batch
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), usageTimeout)
		defer cancel()
		saved, err := store.add(ctx, month, batch)
		t.mu.Lock()
		t.saving = nil
		if err == nil && month == t.month {
			t.unsaved = without(t.unsaved, batch)
		}
		t.result(month, saved, err)
		if err != nil {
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

func without(all, some map[string]Usage) map[string]Usage {
	out := map[string]Usage{}
	for k, u := range all {
		if left := u.minus(some[k]); !left.empty() {
			out[k] = left
		}
	}
	return out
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
	for k, u := range t.unsaved {
		total[k] = total[k].plus(u)
	}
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
	writeJSON(w, http.StatusOK, a.ownUsage(r.Context()))
}

// usageStatus is what a user sees about their own usage.
type usageStatus struct {
	Month    string    `json:"month"`
	Unit     string    `json:"unit"`
	Limit    *float64  `json:"limit"`
	Used     float64   `json:"used"`
	Usage    Usage     `json:"usage"`
	ResetsAt time.Time `json:"resetsAt"`
}

func (a *App) ownUsage(ctx context.Context) usageStatus {
	now := time.Now()
	l := a.settings.Limits
	out := usageStatus{Month: monthOf(now), Unit: l.unit(), ResetsAt: nextMonth(now)}
	user := backend.UserFromContext(ctx)
	if user == nil || user.Login == "" {
		return out
	}
	t := trackerFor(ctx)
	id := t.identify(ctx, user.Login)
	out.Usage = t.used(ctx, id)
	out.Limit, out.Used = l.forUser(id), out.Usage.in(l.unit())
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
		"month":     monthOf(now),
		"resetsAt":  nextMonth(now),
		"users":     users,
		"notSaved":  notSaved,
		"costKnown": a.costKnown(r.Context()),
	})
}

// handleLimits answers the @grafana/assistant SDK: limit 0 means none there.
func (a *App) handleLimits(w http.ResponseWriter, r *http.Request) {
	u := a.ownUsage(r.Context())
	data := map[string]any{"total": u.Used, "limit": 0, "month": u.Month}
	switch {
	case u.Limit != nil && *u.Limit > 0:
		data["limit"] = *u.Limit
	case u.Limit != nil:
		data["total"], data["limit"] = 1, 1
	}
	writeJSON(w, http.StatusOK, map[string]any{"status": "success", "data": data})
}
