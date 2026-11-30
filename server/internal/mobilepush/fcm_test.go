package mobilepush

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestFCMTransport(t *testing.T) {
	for _, tc := range []struct {
		name, body, outcome string
		status              int
	}{
		{"accepted", `{"name":"projects/test/messages/123"}`, "accepted", 200},
		{"unregistered", `{"error":{"details":[{"@type":"type.googleapis.com/google.firebase.fcm.v1.FcmError","errorCode":"UNREGISTERED"}]}}`, "unregistered", 404},
		{"payload error preserves token", `{"error":{"status":"INVALID_ARGUMENT"}}`, "rejected", 400},
		{"permission", `{}`, "configuration", 403},
		{"throttle", `{}`, "retry", 429},
		{"server", `{}`, "retry", 503},
	} {
		t.Run(tc.name, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method != "POST" || r.Header.Get("Content-Type") != "application/json" {
					t.Error("incorrect request")
				}
				var body struct {
					Message struct {
						Token        string            `json:"token"`
						Data         map[string]string `json:"data"`
						Notification any               `json:"notification"`
						Android      struct {
							TTL      string `json:"ttl"`
							Priority string `json:"priority"`
							Package  string `json:"restricted_package_name"`
						} `json:"android"`
					} `json:"message"`
				}
				if json.NewDecoder(r.Body).Decode(&body) != nil {
					t.Fatal("bad JSON")
				}
				m := body.Message
				if m.Token != "secret-device-token" || len(m.Data) != 6 || m.Data["binding_id"] != "binding" ||
					m.Data["backend_id"] != "backend" || m.Data["generation"] != "8" ||
					m.Notification != nil || m.Android.Priority != "HIGH" || m.Android.Package != "ai.multica.mobile" {
					t.Error("unexpected payload contract")
				}
				if m.Android.TTL == "" || m.Android.TTL == "3600s" {
					t.Error("TTL must use remaining expiry")
				}
				w.Header().Set("Retry-After", "120")
				w.WriteHeader(tc.status)
				_, _ = w.Write([]byte(tc.body))
			}))
			defer server.Close()
			s := FCMSender{Config: Config{ProjectID: "project", BackendID: "backend", Package: "ai.multica.mobile"},
				Client: server.Client(), Endpoint: server.URL}
			got := s.Send(context.Background(), Message{ID: "delivery", Token: "secret-device-token",
				BindingID: "binding", Generation: 8, ExpiresAt: time.Now().Add(20 * time.Minute)})
			if got.Outcome != tc.outcome || strings.Contains(got.ProviderID, "secret") {
				t.Fatalf("result: %+v", got)
			}
			if tc.status == 429 && got.RetryAfter != 2*time.Minute {
				t.Fatalf("Retry-After ignored: %+v", got)
			}
		})
	}
}

func TestFCMExpiryAndRetryAfter(t *testing.T) {
	s := FCMSender{}
	if s.Send(context.Background(), Message{ExpiresAt: time.Now().Add(-time.Minute)}).Outcome != "expired" {
		t.Fatal("expired message attempted network delivery")
	}
	now := time.Now().UTC().Truncate(time.Second)
	for _, tc := range []struct {
		value string
		want  time.Duration
	}{
		{"120", 2 * time.Minute}, {"999999", time.Hour}, {"bad", 0}, {"-1", 0},
		{now.Add(3 * time.Minute).Format(http.TimeFormat), 3 * time.Minute},
	} {
		if got := retryAfter(tc.value, now); got != tc.want {
			t.Errorf("retryAfter(%q)=%v want %v", tc.value, got, tc.want)
		}
	}
}

func TestQuotaRetryFloor(t *testing.T) {
	for _, tc := range []struct {
		name, header string
		minimum      time.Duration
	}{
		{"absent", "", time.Minute}, {"invalid", "invalid", time.Minute},
		{"zero", "0", time.Minute}, {"negative", "-1", time.Minute},
		{"short", "15", time.Minute}, {"long", "120", 2 * time.Minute},
		{"past date", time.Now().Add(-time.Minute).UTC().Format(http.TimeFormat), time.Minute},
		{"future date", time.Now().Add(3 * time.Minute).UTC().Format(http.TimeFormat), 179 * time.Second},
	} {
		t.Run(tc.name, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.Header().Set("Retry-After", tc.header)
				w.WriteHeader(http.StatusTooManyRequests)
				_, _ = w.Write([]byte(`{"error":{"details":[{"@type":"type.googleapis.com/google.firebase.fcm.v1.FcmError","errorCode":"QUOTA_EXCEEDED"}]}}`))
			}))
			defer server.Close()
			s := FCMSender{Client: server.Client(), Endpoint: server.URL}
			got := s.Send(context.Background(), Message{ExpiresAt: time.Now().Add(time.Hour)})
			if got.Outcome != "retry" || got.RetryAfter < tc.minimum {
				t.Fatalf("quota retried too early: %+v want at least %v", got, tc.minimum)
			}
			if tc.name != "future date" && got.RetryAfter != tc.minimum {
				t.Fatalf("provider delay lost: %+v want %v", got, tc.minimum)
			}
		})
	}
}
