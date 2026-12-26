package plugin

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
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
)

// grafanaStore keeps the usage in Grafana's own database: in the "user
// storage" of the plugin's service account, which other users can't read or
// change. Nothing has to be set up, and it survives a new container.
type grafanaStore struct {
	url, token, namespace string
	client                *http.Client

	mu   sync.Mutex
	name string
}

// storeFromContext returns nil when Grafana has no service account for the plugin.
func storeFromContext(ctx context.Context, p backend.PluginContext) *grafanaStore {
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
	namespace := p.Namespace
	if namespace == "" {
		namespace = "default"
	}
	return &grafanaStore{url: strings.TrimSuffix(appURL, "/"), token: token, namespace: namespace, client: &http.Client{Timeout: usageTimeout}}
}

func (s *grafanaStore) same(o *grafanaStore) bool {
	return s.url == o.url && s.token == o.token && s.namespace == o.namespace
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

func (s *grafanaStore) userUID(ctx context.Context, login string) (string, error) {
	var u struct {
		UID string `json:"uid"`
	}
	err := s.call(ctx, http.MethodGet, "/api/users/lookup?loginOrEmail="+url.QueryEscape(login), nil, &u)
	if hasStatus(err, http.StatusNotFound) {
		return "", nil
	}
	return u.UID, err
}

// objectName is "<plugin>:<service account UID>"; Grafana accepts no other name.
func (s *grafanaStore) objectName(ctx context.Context) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.name != "" {
		return s.name, nil
	}
	var me, account struct {
		UID string `json:"uid"`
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

func (o *storageObject) usage(month string) (map[string]Usage, error) {
	out := map[string]Usage{}
	if raw := o.Spec.Data[usageKeyPrefix+month]; raw != "" {
		if err := json.Unmarshal([]byte(raw), &out); err != nil {
			return nil, fmt.Errorf("the saved usage can't be read: %w", err)
		}
	}
	return out, nil
}

func (s *grafanaStore) load(ctx context.Context, month string) (map[string]Usage, error) {
	o, err := s.get(ctx)
	if err != nil {
		return nil, err
	}
	return o.usage(month)
}

func (s *grafanaStore) add(ctx context.Context, month string, d map[string]Usage) (map[string]Usage, error) {
	for attempt := 1; ; attempt++ {
		o, err := s.get(ctx)
		if err != nil {
			return nil, err
		}
		usage, err := o.usage(month)
		if err != nil {
			return nil, err
		}
		for k, x := range d {
			usage[k] = usage[k].plus(x)
		}
		raw, err := json.Marshal(usage)
		if err != nil {
			return nil, err
		}
		o.Spec.Data[usageKeyPrefix+month] = string(raw)
		dropOldMonths(o.Spec.Data, month)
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
	oldest := usageKeyPrefix + monthOf(t.AddDate(0, 1-usageMonthsKept, 0))
	for k := range data {
		if strings.HasPrefix(k, usageKeyPrefix) && k < oldest {
			delete(data, k)
		}
	}
}
