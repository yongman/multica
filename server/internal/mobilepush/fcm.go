// Package mobilepush delivers generic Android alerts for committed task inbox rows.
package mobilepush

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"golang.org/x/oauth2"
	"golang.org/x/oauth2/google"
)

const Scope = "https://www.googleapis.com/auth/firebase.messaging"

type Config struct {
	ProjectID string `json:"project_id"`
	BackendID string `json:"backend_id"`
	Package   string `json:"package_name"`
}

func ConfigFromEnv() (Config, error) {
	c := Config{
		ProjectID: os.Getenv("MULTICA_FCM_PROJECT_ID"),
		BackendID: os.Getenv("MULTICA_FCM_BACKEND_ID"),
		Package:   os.Getenv("MULTICA_FCM_ANDROID_PACKAGE"),
	}
	if c == (Config{}) {
		return c, nil
	}
	if !regexp.MustCompile(`^[a-z][a-z0-9-]{4,61}[a-z0-9]$`).MatchString(c.ProjectID) ||
		uuid.Validate(c.BackendID) != nil || !regexp.MustCompile(`^[a-zA-Z][a-zA-Z0-9_.]+$`).MatchString(c.Package) {
		return Config{}, fmt.Errorf("FCM requires a valid project ID, backend UUID and Android package")
	}
	return c, nil
}

type Message struct {
	ID, Token, BindingID string
	Generation           int64
	ExpiresAt            time.Time
}

type Result struct {
	Outcome, ProviderID string
	RetryAfter          time.Duration
}

type Sender interface {
	Send(context.Context, Message) Result
}

type FCMSender struct {
	Config Config
	Client *http.Client
	// Endpoint is injected by transport tests, never by a device request.
	Endpoint string
}

func NewFCMSender(ctx context.Context, c Config) (*FCMSender, error) {
	credentials, err := google.FindDefaultCredentials(ctx, Scope)
	if err != nil {
		return nil, fmt.Errorf("FCM application default credentials unavailable")
	}
	client := oauth2.NewClient(ctx, credentials.TokenSource)
	client.Timeout = 15 * time.Second
	return &FCMSender{Config: c, Client: client}, nil
}

func (s *FCMSender) Send(ctx context.Context, m Message) Result {
	ttl := int64(time.Until(m.ExpiresAt).Seconds())
	if ttl < 1 {
		return Result{Outcome: "expired"}
	}
	if ttl > 3600 {
		ttl = 3600
	}
	// Data-only messages let the native service reject retired bindings before
	// anything reaches the tray, including after an offline logout.
	payload := map[string]any{"message": map[string]any{
		"token": m.Token,
		"data": map[string]string{
			"v": "1", "delivery_id": m.ID, "binding_id": m.BindingID,
			"generation": strconv.FormatInt(m.Generation, 10),
			"backend_id": s.Config.BackendID,
			"expires_at": strconv.FormatInt(m.ExpiresAt.Unix(), 10),
		},
		"android": map[string]any{
			"priority": "HIGH", "ttl": fmt.Sprintf("%ds", ttl),
			"restricted_package_name": s.Config.Package,
		},
	}}
	body, _ := json.Marshal(payload)
	endpoint := s.Endpoint
	if endpoint == "" {
		endpoint = "https://fcm.googleapis.com/v1/projects/" + s.Config.ProjectID + "/messages:send"
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return Result{Outcome: "configuration"}
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := s.Client.Do(req)
	if err != nil {
		return Result{Outcome: "retry"}
	}
	defer resp.Body.Close()
	var response struct {
		Name  string `json:"name"`
		Error struct {
			Details []struct {
				Type string `json:"@type"`
				Code string `json:"errorCode"`
			} `json:"details"`
		} `json:"error"`
	}
	_ = json.NewDecoder(io.LimitReader(resp.Body, 64<<10)).Decode(&response)
	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		return Result{Outcome: "accepted", ProviderID: response.Name}
	}
	for _, detail := range response.Error.Details {
		if strings.HasSuffix(detail.Type, "/google.firebase.fcm.v1.FcmError") && detail.Code == "UNREGISTERED" {
			return Result{Outcome: "unregistered"}
		}
	}
	// A generic INVALID_ARGUMENT may describe our payload. It is not evidence
	// that a registration token should be deleted.
	if resp.StatusCode == 429 || resp.StatusCode >= 500 {
		delay := retryAfter(resp.Header.Get("Retry-After"), time.Now())
		// FCM quota exhaustion requires at least a one-minute initial backoff.
		if resp.StatusCode == 429 {
			delay = max(delay, time.Minute)
		}
		return Result{Outcome: "retry", RetryAfter: delay}
	}
	if resp.StatusCode == 401 || resp.StatusCode == 403 {
		return Result{Outcome: "configuration"}
	}
	return Result{Outcome: "rejected"}
}

func retryAfter(value string, now time.Time) time.Duration {
	if seconds, err := strconv.Atoi(value); err == nil && seconds > 0 {
		return time.Duration(min(seconds, 3600)) * time.Second
	}
	if date, err := http.ParseTime(value); err == nil {
		return min(max(date.Sub(now), 0), time.Hour)
	}
	return 0
}
