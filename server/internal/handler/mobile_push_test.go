package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/multica-ai/multica/server/internal/auth"
	"github.com/multica-ai/multica/server/internal/mobilepush"
	"github.com/multica-ai/multica/server/internal/testutil"
)

type pushTestSender struct{}

func (pushTestSender) Send(context.Context, mobilepush.Message) mobilepush.Result {
	return mobilepush.Result{Outcome: "accepted"}
}

func TestMobilePushRegistrationHTTP(t *testing.T) {
	config := mobilepush.Config{ProjectID: "synthetic-project", BackendID: uuid.NewString(), Package: "ai.multica.mobile"}
	h := &Handler{MobilePush: &mobilepush.Service{Pool: testPool, Config: config, Sender: pushTestSender{}}}
	input := mobilepush.Registration{
		ID: uuid.NewString(), Secret: strings.Repeat("cd", 32), Generation: 1, BindingID: uuid.NewString(),
		Token: "test-token-" + uuid.NewString(), ProjectID: config.ProjectID, BackendID: config.BackendID, Package: config.Package,
	}
	dbfx.Cleanup(t, "DELETE FROM mobile_push_device WHERE id=$1", input.ID)
	request := func(value any) *http.Request {
		return testutil.WithHeaders(testutil.JSONRequest("PUT", "/api/mobile-push/registration", value), "X-User-ID", testUserID)
	}
	testutil.Call(t, h.RegisterMobilePush, request(input)).Want(http.StatusNoContent)
	wrong := input
	wrong.Secret = strings.Repeat("ab", 32)
	testutil.Call(t, h.RegisterMobilePush, request(wrong)).Want(http.StatusConflict)
	wrong = input
	wrong.ProjectID = "foreign-project"
	testutil.Call(t, h.RegisterMobilePush, request(wrong)).Want(http.StatusBadRequest)
	wrong = input
	wrong.ID = "not-a-uuid"
	testutil.Call(t, h.RegisterMobilePush, request(wrong)).Want(http.StatusBadRequest)
	testutil.Call(t, h.RegisterMobilePush, testutil.WithHeaders(request(input), "X-Actor-Source", "task_token")).Want(http.StatusForbidden)
	testutil.Call(t, h.RegisterMobilePush, testutil.JSONRequest("PUT", "/api/mobile-push/registration", input)).Want(http.StatusUnauthorized)

	input.Generation++
	// No user header: the installation capability must survive offline logout.
	testutil.Call(t, h.RevokeMobilePush, testutil.JSONRequest("POST", "/api/mobile-push/revoke", input)).Want(http.StatusNoContent)
	input.Generation--
	testutil.Call(t, h.RegisterMobilePush, request(input)).Want(http.StatusConflict)

	input.ID = uuid.NewString()
	dbfx.Cleanup(t, "DELETE FROM mobile_push_device WHERE id=$1", input.ID)
	testutil.Call(t, h.RevokeMobilePush, testutil.JSONRequest("POST", "/api/mobile-push/revoke", input)).Want(http.StatusConflict)
	input.RevokeTicket = mobilepush.RevokeTicket(auth.JWTSecret(), time.Now())
	testutil.Call(t, h.RevokeMobilePush, testutil.JSONRequest("POST", "/api/mobile-push/revoke", input)).Want(http.StatusNoContent)
}

func TestMobilePushDisabledConfig(t *testing.T) {
	h := &Handler{}
	var result map[string]any
	testutil.Call(t, h.MobilePushConfig, testutil.JSONRequest("GET", "/api/mobile-push/config", nil)).Want(http.StatusOK).JSON(&result)
	if result["enabled"] != false {
		data, _ := json.Marshal(result)
		t.Fatalf("disabled config: %s", data)
	}
}
