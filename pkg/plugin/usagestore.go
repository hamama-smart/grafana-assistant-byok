package plugin

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/grafana/grafana-plugin-sdk-go/backend"
)

const (
	pluginID       = "grafana-assistant-app"
	usageKeyPrefix = "usage-"
	// Months kept in the storage: this one and the one before.
	usageMonthsKept = 2
	saveAttempts    = 5
	// How long a writer's last batch is remembered, far longer than it retries one.
	batchesKept = 7 * 24 * time.Hour
)

// grafanaStore keeps the usage in Grafana's own database: in the "user
// storage" of the plugin's service account, which other users can't read or
// change. Nothing has to be set up, and it survives a new container.
type grafanaStore struct {
	url, token string
	// org is whose usage this is.
	org    int64
	client *http.Client

	mu sync.Mutex
	// name and namespace of the object, once known.
	name, namespace string
}

// storeFromContext returns nil when Grafana has no service account for the plugin.
func storeFromContext(ctx context.Context, org int64) *grafanaStore {
	cfg := backend.GrafanaConfigFromContext(ctx)
	if cfg == nil {
		return nil
	}
	appURL, err := cfg.AppURL()
	if err != nil || appURL == "" {
		return nil
	}
	token, err := cfg.PluginAppClientSecret()
	if err != nil || token == "" {
		return nil
	}
	return &grafanaStore{url: strings.TrimSuffix(appURL, "/"), token: token, org: org, client: &http.Client{Timeout: usageTimeout}}
}

func (s *grafanaStore) same(o *grafanaStore) bool {
	return s.url == o.url && s.token == o.token
}

type grafanaError struct {
	status int
	text   string
}

func (e *grafanaError) Error() string { return e.text }

func hasStatus(err error, status int) bool {
	var e *grafanaError
	return errors.As(err, &e) && e.status == status
}

func (s *grafanaStore) call(ctx context.Context, method, path string, body, out any) error {
	var r io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			return err
		}
		r = bytes.NewReader(b)
	}
	req, err := http.NewRequestWithContext(ctx, method, s.url+path, r)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+s.token)
	req.Header.Set("Content-Type", "application/json")
	res, err := s.client.Do(req)
	if err != nil {
		return fmt.Errorf("Grafana can't be reached at its own address: %w", err)
	}
	defer res.Body.Close()
	if res.StatusCode >= 300 {
		var m struct {
			Message string `json:"message"`
		}
		_ = json.NewDecoder(io.LimitReader(res.Body, 64<<10)).Decode(&m)
		return &grafanaError{res.StatusCode, fmt.Sprintf("Grafana refused the plugin's service account (%d %s)", res.StatusCode, m.Message)}
	}
	return json.NewDecoder(res.Body).Decode(out)
}

// objectName is "<plugin>:<service account UID>"; Grafana accepts no other name.
func (s *grafanaStore) objectName(ctx context.Context) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.name != "" {
		return s.name, nil
	}
	var me, account struct {
		UID   string `json:"uid"`
		OrgID int64  `json:"orgId"`
	}
	if err := s.call(ctx, http.MethodGet, "/api/user", nil, &me); err != nil {
		return "", err
	}
	id, ok := strings.CutPrefix(me.UID, "service-account:")
	if !ok {
		return "", fmt.Errorf("the plugin isn't signed in to Grafana as a service account")
	}
	if _, err := strconv.Atoi(id); err == nil {
		if err := s.call(ctx, http.MethodGet, "/api/serviceaccounts/"+id, nil, &account); err != nil {
			return "", err
		}
		id = account.UID
	}
	// The account belongs to one organization, whichever one it's used in, so
	// every organization's usage is kept there.
	s.namespace = "default"
	if me.OrgID > 1 {
		s.namespace = fmt.Sprintf("org-%d", me.OrgID)
	}
	s.name = pluginID + ":" + id
	return s.name, nil
}

type storageObject struct {
	Kind       string          `json:"kind"`
	APIVersion string          `json:"apiVersion"`
	Metadata   storageMetadata `json:"metadata"`
	Spec       struct {
		Data map[string]string `json:"data"`
	} `json:"spec"`
}

type storageMetadata struct {
	Name            string            `json:"name"`
	Namespace       string            `json:"namespace,omitempty"`
	ResourceVersion string            `json:"resourceVersion,omitempty"`
	Labels          map[string]string `json:"labels,omitempty"`
}

func (s *grafanaStore) path() string {
	return "/apis/userstorage.grafana.app/v0alpha1/namespaces/" + url.PathEscape(s.namespace) + "/user-storage"
}

// get returns the stored object, or a new one without a version.
func (s *grafanaStore) get(ctx context.Context) (*storageObject, error) {
	name, err := s.objectName(ctx)
	if err != nil {
		return nil, err
	}
	var o storageObject
	err = s.call(ctx, http.MethodGet, s.path()+"/"+url.PathEscape(name), nil, &o)
	if hasStatus(err, http.StatusNotFound) {
		o = storageObject{Kind: "UserStorage", APIVersion: "userstorage.grafana.app/v0alpha1"}
		o.Metadata.Name = name
		o.Metadata.Labels = map[string]string{"service": pluginID, "user": strings.TrimPrefix(name, pluginID+":")}
	} else if err != nil {
		return nil, err
	}
	if o.Spec.Data == nil {
		o.Spec.Data = map[string]string{}
	}
	return &o, nil
}

func (s *grafanaStore) usageKey(month string) string {
	return fmt.Sprintf("%s%d-%s", usageKeyPrefix, s.org, month)
}

func (o *storageObject) read(key string, out any) error {
	if raw := o.Spec.Data[key]; raw != "" {
		if err := json.Unmarshal([]byte(raw), out); err != nil {
			return fmt.Errorf("the saved usage can't be read: %w", err)
		}
	}
	return nil
}

func (o *storageObject) write(key string, v any) error {
	raw, err := json.Marshal(v)
	o.Spec.Data[key] = string(raw)
	return err
}

func (s *grafanaStore) load(ctx context.Context, month string) (map[string]Usage, error) {
	o, err := s.get(ctx)
	if err != nil {
		return nil, err
	}
	usage := map[string]Usage{}
	return usage, o.read(s.usageKey(month), &usage)
}

// savedBatch is the last batch of one writer.
type savedBatch struct {
	Number int64     `json:"n"`
	At     time.Time `json:"at"`
}

func (s *grafanaStore) add(ctx context.Context, b usageBatch) (map[string]Usage, error) {
	key, batchesKey := s.usageKey(b.month), fmt.Sprintf("batches-%d", s.org)
	for attempt := 1; ; attempt++ {
		o, err := s.get(ctx)
		if err != nil {
			return nil, err
		}
		usage, batches := map[string]Usage{}, map[string]savedBatch{}
		if err := errors.Join(o.read(key, &usage), o.read(batchesKey, &batches)); err != nil {
			return nil, err
		}
		if batches[b.writer].Number >= b.number {
			// Saved by an earlier try whose answer got lost.
			return usage, nil
		}
		for k, x := range b.usage {
			usage[k] = usage[k].plus(x)
		}
		now := time.Now().UTC()
		maps.DeleteFunc(batches, func(_ string, x savedBatch) bool { return now.Sub(x.At) > batchesKept })
		batches[b.writer] = savedBatch{b.number, now}
		if err := errors.Join(o.write(key, usage), o.write(batchesKey, batches)); err != nil {
			return nil, err
		}
		dropOldMonths(o.Spec.Data, b.month)
		method, path := http.MethodPost, s.path()
		if o.Metadata.ResourceVersion != "" {
			method, path = http.MethodPut, path+"/"+url.PathEscape(o.Metadata.Name)
		}
		var saved storageObject
		err = s.call(ctx, method, path, o, &saved)
		if err == nil {
			return usage, nil
		}
		// Another Grafana replica saved in between: add to its numbers.
		if !hasStatus(err, http.StatusConflict) || attempt >= saveAttempts {
			return nil, err
		}
	}
}

func dropOldMonths(data map[string]string, month string) {
	t, err := time.Parse("2006-01", month)
	if err != nil {
		return
	}
	oldest := monthOf(t.AddDate(0, 1-usageMonthsKept, 0))
	for k := range data {
		if strings.HasPrefix(k, usageKeyPrefix) && k[max(0, len(k)-len(oldest)):] < oldest {
			delete(data, k)
		}
	}
}
