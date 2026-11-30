package handler

import (
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/multica-ai/multica/server/internal/auth"
	"github.com/multica-ai/multica/server/internal/mobilepush"
)

func (h *Handler) MobilePushConfig(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if h.MobilePush == nil || h.MobilePush.Sender == nil {
		writeJSON(w, http.StatusOK, map[string]any{"enabled": false})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"enabled": true, "config": h.MobilePush.Config,
		"revocation_ticket": mobilepush.RevokeTicket(auth.JWTSecret(), time.Now())})
}

func readPushRegistration(w http.ResponseWriter, r *http.Request, binding bool) (mobilepush.Registration, bool) {
	var input mobilepush.Registration
	r.Body = http.MaxBytesReader(w, r.Body, 8<<10)
	if json.NewDecoder(r.Body).Decode(&input) != nil {
		writeError(w, http.StatusBadRequest, "invalid push registration")
		return input, false
	}
	if _, ok := parseUUIDOrBadRequest(w, input.ID, "installation_id"); !ok {
		return input, false
	}
	secret, err := hex.DecodeString(input.Secret)
	if err != nil || len(secret) != 32 || input.Generation < 1 || input.Generation > 9007199254740991 {
		writeError(w, http.StatusBadRequest, "invalid installation capability or generation")
		return input, false
	}
	if binding {
		if _, ok := parseUUIDOrBadRequest(w, input.BindingID, "binding_id"); !ok {
			return input, false
		}
		if len(input.Token) < 20 || len(input.Token) > 4096 {
			writeError(w, http.StatusBadRequest, "invalid push token")
			return input, false
		}
	}
	return input, true
}

func pushWriteResult(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, mobilepush.ErrConflict):
		writeError(w, http.StatusConflict, "installation ownership or generation conflict")
	case err != nil:
		writeError(w, http.StatusServiceUnavailable, "push registration unavailable")
	default:
		w.WriteHeader(http.StatusNoContent)
	}
}

func (h *Handler) RegisterMobilePush(w http.ResponseWriter, r *http.Request) {
	if isMachineCredentialActor(r) {
		writeError(w, http.StatusForbidden, "push registration requires a human account")
		return
	}
	user, ok := requireUserID(w, r)
	if !ok {
		return
	}
	if h.MobilePush == nil || h.MobilePush.Sender == nil {
		writeError(w, http.StatusServiceUnavailable, "FCM is not configured")
		return
	}
	input, ok := readPushRegistration(w, r, true)
	if !ok {
		return
	}
	c := h.MobilePush.Config
	if input.ProjectID != c.ProjectID || input.BackendID != c.BackendID || input.Package != c.Package {
		writeError(w, http.StatusBadRequest, "push configuration does not match this application")
		return
	}
	pushWriteResult(w, h.MobilePush.Register(r.Context(), user, input))
}

func (h *Handler) RevokeMobilePush(w http.ResponseWriter, r *http.Request) {
	input, ok := readPushRegistration(w, r, false)
	if !ok {
		return
	}
	if h.MobilePush == nil {
		writeError(w, http.StatusServiceUnavailable, "push registration unavailable")
		return
	}
	allowCreate := mobilepush.ValidRevokeTicket(auth.JWTSecret(), input.RevokeTicket, time.Now())
	pushWriteResult(w, h.MobilePush.Revoke(r.Context(), input, allowCreate))
}

func (h *Handler) MobilePushTarget(w http.ResponseWriter, r *http.Request) {
	if isMachineCredentialActor(r) {
		writeError(w, http.StatusForbidden, "push navigation requires a human account")
		return
	}
	user, ok := requireUserID(w, r)
	if !ok {
		return
	}
	id := chi.URLParam(r, "deliveryId")
	if _, ok := parseUUIDOrBadRequest(w, id, "delivery_id"); !ok {
		return
	}
	if h.MobilePush == nil {
		writeError(w, http.StatusNotFound, "notification unavailable")
		return
	}
	target, err := h.MobilePush.Target(r.Context(), id, user)
	if errors.Is(err, pgx.ErrNoRows) {
		writeError(w, http.StatusNotFound, "notification unavailable")
		return
	}
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, "notification unavailable")
		return
	}
	writeJSON(w, http.StatusOK, target)
}
