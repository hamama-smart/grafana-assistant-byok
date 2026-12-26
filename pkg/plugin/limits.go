package plugin

import (
	"fmt"
	"time"
)

// Limits are the monthly usage limits set by the admin, in dollars.
type Limits struct {
	// Default applies to everyone without a limit of their own; nil = no limit.
	Default *float64 `json:"default"`
	// Users have a limit of their own.
	Users []UserLimit `json:"users"`
}

// UserLimit is one user's own monthly limit.
type UserLimit struct {
	// UID is the user's permanent ID. Users can change their login themselves,
	// so it only counts when the UID is missing here (settings written by hand)
	// or unknown for the user.
	UID   string `json:"uid"`
	Login string `json:"login"`
	// Limit is nil for no limit; 0 keeps the user from using the assistant.
	Limit *float64 `json:"limit"`
}

// forUser returns the user's monthly limit, nil for none.
func (l Limits) forUser(u userID) *float64 {
	for _, x := range l.Users {
		if x.UID != "" && x.UID == u.UID {
			return x.Limit
		}
	}
	for _, x := range l.Users {
		if (x.UID == "" || u.UID == "") && x.Login != "" && x.Login == u.Login {
			return x.Limit
		}
	}
	return l.Default
}

// Usage is what one user used in a month.
type Usage struct {
	// Login is the user's name when they last used the assistant, for display.
	Login    string  `json:"login,omitempty"`
	Cost     float64 `json:"cost"`
	Tokens   int64   `json:"tokens"`
	Requests int64   `json:"requests"`
}

func (u Usage) plus(d Usage) Usage {
	if d.Login != "" {
		u.Login = d.Login
	}
	u.Cost += d.Cost
	u.Tokens += d.Tokens
	u.Requests += d.Requests
	return u
}

func (u Usage) minus(d Usage) Usage {
	u.Cost -= d.Cost
	u.Tokens -= d.Tokens
	u.Requests -= d.Requests
	return u
}

func (u Usage) empty() bool { return u.Requests == 0 && u.Tokens == 0 && u.Cost < 1e-12 }

func monthOf(t time.Time) string { return t.UTC().Format("2006-01") }

// nextMonth is when the limits start over.
func nextMonth(t time.Time) time.Time {
	y, m, _ := t.UTC().Date()
	return time.Date(y, m+1, 1, 0, 0, 0, 0, time.UTC)
}

// limitMessage tells the user that their limit is reached.
func limitMessage(limit float64, now time.Time) string {
	if limit <= 0 {
		return "Your Grafana admin hasn't given you access to the assistant."
	}
	return fmt.Sprintf("You've reached your monthly limit for the assistant ($%.2f). It starts over on %s. A Grafana admin can raise it.",
		limit, nextMonth(now).Format("January 2"))
}
