package mobilepush

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/multica-ai/multica/server/internal/inbox"
)

func (s *Service) dispatch(ctx context.Context, d delivery) Result {
	if !time.Now().Before(d.ExpiresAt) {
		return Result{Outcome: "expired"}
	}
	var typ string
	var prefs []byte
	// Fail closed, using the primary DB immediately before sending. The
	// source workspace's preferences apply even while the phone views another.
	err := s.Pool.QueryRow(ctx, `
SELECT dev.token,i.type,COALESCE(
 (SELECT preferences FROM notification_preference p WHERE p.workspace_id=i.workspace_id AND p.user_id=i.recipient_id),'{}'::jsonb)
FROM mobile_push_delivery q
JOIN mobile_push_device dev ON dev.id=q.device_id AND dev.generation=q.generation AND dev.binding_id=q.binding_id
`+visibleTarget+`
AND q.id=$1 AND NOT dev.revoked AND dev.token IS NOT NULL AND dev.user_id=i.recipient_id
AND dev.package_name=$2 AND dev.updated_at>now()-interval '30 days'
AND NOT i.read AND NOT i.archived AND (i.snoozed_until IS NULL OR i.snoozed_until<=now())
AND (i.actor_type IS DISTINCT FROM 'member' OR i.actor_id IS DISTINCT FROM i.recipient_id)`,
		d.ID, s.Config.Package).Scan(&d.Token, &typ, &prefs)
	if errors.Is(err, pgx.ErrNoRows) {
		return Result{Outcome: "suppressed"}
	}
	if err != nil {
		return Result{Outcome: "retry"}
	}
	var p map[string]string
	if json.Unmarshal(prefs, &p) != nil {
		return Result{Outcome: "suppressed"}
	}
	if _, ok := inbox.Group(typ); !ok || p["system_notifications"] == "muted" || inbox.Muted(p, typ) {
		return Result{Outcome: "suppressed"}
	}
	result := s.Sender.Send(ctx, d.Message)
	if result.Outcome == "unregistered" {
		// An invalid old token cannot revoke a newer registration.
		_, err = s.Pool.Exec(ctx, `UPDATE mobile_push_device SET token=NULL,revoked=true
WHERE id=$1 AND generation=$2 AND token=$3`, d.DeviceID, d.Generation, d.Token)
		if err != nil {
			return Result{Outcome: "retry"}
		}
	}
	return result
}

// RunOnce is bounded so shutdown and other work are not starved by a backlog.
func (s *Service) RunOnce(ctx context.Context) error {
	for range 32 {
		d, err := s.claim(ctx)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		sendCtx, cancel := context.WithTimeout(ctx, 20*time.Second)
		result := s.dispatch(sendCtx, d)
		cancel()
		if err := s.finish(ctx, d, result); err != nil {
			return err
		}
		slog.Info("mobile push delivery", "delivery_id", d.ID, "attempt", d.Attempts, "outcome", result.Outcome)
	}
	return nil
}

func (s *Service) Run(ctx context.Context) {
	tick := time.NewTicker(2 * time.Second)
	defer tick.Stop()
	cleanup := time.NewTicker(time.Hour)
	defer cleanup.Stop()
	for {
		if err := s.RunOnce(ctx); err != nil && ctx.Err() == nil {
			slog.Warn("mobile push queue unavailable")
		}
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		case <-cleanup.C:
			// Cap each sweep; tombstones intentionally survive to reject
			// delayed registration attempts. Clear stale endpoint tokens.
			_, _ = s.Pool.Exec(ctx, `DELETE FROM mobile_push_delivery WHERE id IN
 (SELECT id FROM mobile_push_delivery WHERE expires_at<now()-interval '7 days' LIMIT 5000)`)
			_, _ = s.Pool.Exec(ctx, `UPDATE mobile_push_device SET token=NULL,revoked=true
WHERE NOT revoked AND updated_at<now()-interval '30 days'`)
		}
	}
}
