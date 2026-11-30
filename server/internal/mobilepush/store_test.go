package mobilepush

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/multica-ai/multica/server/internal/testutil"
	"github.com/multica-ai/multica/server/internal/util"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

type fakeSender struct {
	result Result
	sent   []Message
}

func (f *fakeSender) Send(_ context.Context, m Message) Result {
	f.sent = append(f.sent, m)
	return f.result
}

func pushFixture(t *testing.T) (*Service, *testutil.Fixture, Registration, *fakeSender) {
	t.Helper()
	url := os.Getenv("DATABASE_URL")
	if url == "" {
		t.Skip("DATABASE_URL required for mobile push transaction tests")
	}
	pool, err := pgxpool.New(context.Background(), url)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	f := testutil.New(pool, "", "")
	f.UserID = f.Insert(t, "user", testutil.Cols{"name": "Push test", "email": uuid.NewString() + "@example.test"})
	f.WorkspaceID = f.Insert(t, "workspace", testutil.Cols{"name": "Push", "slug": "push-" + uuid.NewString(), "issue_prefix": "PUS"})
	f.Insert(t, "member", testutil.Cols{"workspace_id": f.WorkspaceID, "user_id": f.UserID, "role": "owner"})
	r := Registration{ID: uuid.NewString(), Secret: strings.Repeat("ab", 32), Generation: 1,
		BindingID: uuid.NewString(), Token: "fake-token-" + uuid.NewString(), Package: "ai.multica.mobile"}
	sender := &fakeSender{result: Result{Outcome: "accepted", ProviderID: "fake/message"}}
	s := &Service{Pool: pool, Config: Config{Package: r.Package}, Sender: sender}
	if err := s.Register(context.Background(), f.UserID, r); err != nil {
		t.Fatal(err)
	}
	f.Cleanup(t, "DELETE FROM mobile_push_device WHERE id=$1", r.ID)
	f.Cleanup(t, "DELETE FROM mobile_push_delivery WHERE device_id=$1", r.ID)
	return s, f, r, sender
}

func notification(t *testing.T, f *testutil.Fixture, issue string) string {
	t.Helper()
	return f.Insert(t, "inbox_item", testutil.Cols{
		"workspace_id": f.WorkspaceID, "recipient_type": "member", "recipient_id": f.UserID,
		"type": "new_comment", "severity": "info", "title": "Private synthetic title", "issue_id": issue,
	})
}

func deliveryFor(t *testing.T, s *Service, id string) delivery {
	t.Helper()
	var d delivery
	err := s.Pool.QueryRow(context.Background(), `SELECT id::text,device_id::text,generation,binding_id::text,expires_at
FROM mobile_push_delivery WHERE inbox_id=$1`, id).Scan(&d.ID, &d.DeviceID, &d.Generation, &d.BindingID, &d.ExpiresAt)
	if err != nil {
		t.Fatal(err)
	}
	return d
}

func TestRegistrationOwnershipAndRetirement(t *testing.T) {
	s, f, r, _ := pushFixture(t)
	ctx := context.Background()
	stolen := r
	stolen.Secret = strings.Repeat("cd", 32)
	if err := s.Register(ctx, f.UserID, stolen); !errors.Is(err, ErrConflict) {
		t.Fatalf("stolen capability: %v", err)
	}
	stolen = r
	stolen.ID = uuid.NewString()
	if err := s.Register(ctx, f.UserID, stolen); !errors.Is(err, ErrConflict) {
		t.Fatalf("token reassignment: %v", err)
	}
	next := r
	next.Generation = 3
	next.BindingID = uuid.NewString()
	if err := s.Register(ctx, f.UserID, next); err != nil {
		t.Fatal(err)
	}
	if err := s.Revoke(ctx, r, false); !errors.Is(err, ErrConflict) {
		t.Fatalf("old revoke disabled current binding: %v", err)
	}
	next.Generation = 4
	if err := s.Revoke(ctx, next, false); err != nil {
		t.Fatal(err)
	}
	if err := s.Register(ctx, f.UserID, next); !errors.Is(err, ErrConflict) {
		t.Fatalf("retired generation resurrected: %v", err)
	}
	// Offline logout may reach the server before its first registration.
	next.ID = uuid.NewString()
	f.Cleanup(t, "DELETE FROM mobile_push_device WHERE id=$1", next.ID)
	if err := s.Revoke(ctx, next, false); !errors.Is(err, ErrConflict) {
		t.Fatalf("anonymous tombstone creation: %v", err)
	}
	if err := s.Revoke(ctx, next, true); err != nil {
		t.Fatal(err)
	}
	if err := s.Register(ctx, f.UserID, next); !errors.Is(err, ErrConflict) {
		t.Fatalf("late first registration resurrected: %v", err)
	}
}

func TestAtomicIntentAndAuthorization(t *testing.T) {
	for _, scenario := range []string{"allowed", "read", "archived", "snoozed", "workspace removed", "private project", "group muted", "system muted", "self actor", "retired"} {
		t.Run(scenario, func(t *testing.T) {
			s, f, r, sender := pushFixture(t)
			issue := f.Issue(t, "Synthetic issue")
			id := notification(t, f, issue)
			d := deliveryFor(t, s, id)
			switch scenario {
			case "read", "archived":
				f.Exec(t, "UPDATE inbox_item SET "+scenario+"=true WHERE id=$1", id)
			case "snoozed":
				f.Exec(t, "UPDATE inbox_item SET snoozed_until=now()+interval '1 hour' WHERE id=$1", id)
			case "workspace removed":
				f.Exec(t, "DELETE FROM member WHERE workspace_id=$1 AND user_id=$2", f.WorkspaceID, f.UserID)
			case "private project":
				project := f.Project(t, "Private", testutil.Cols{"visibility": "private"})
				f.Exec(t, "UPDATE issue SET project_id=$2 WHERE id=$1", issue, project)
			case "group muted", "system muted":
				group := "comments"
				if scenario == "system muted" {
					group = "system_notifications"
				}
				f.Insert(t, "notification_preference", testutil.Cols{"workspace_id": f.WorkspaceID, "user_id": f.UserID,
					"preferences": `{"` + group + `":"muted"}`})
			case "self actor":
				f.Exec(t, "UPDATE inbox_item SET actor_type='member',actor_id=$2 WHERE id=$1", id, f.UserID)
			case "retired":
				r.Generation++
				if err := s.Revoke(context.Background(), r, false); err != nil {
					t.Fatal(err)
				}
			}
			got := s.dispatch(context.Background(), d)
			want := "suppressed"
			if scenario == "allowed" {
				want = "accepted"
			}
			if got.Outcome != want {
				t.Fatalf("outcome=%s want=%s", got.Outcome, want)
			}
			if (len(sender.sent) > 0) != (scenario == "allowed") {
				t.Fatalf("unexpected provider invocation")
			}
			_, err := s.Target(context.Background(), d.ID, uuid.NewString())
			if !errors.Is(err, pgx.ErrNoRows) {
				t.Fatalf("other user target: %v", err)
			}
		})
	}
}

func TestIntentTransactionAndReplicaClaims(t *testing.T) {
	s, f, _, _ := pushFixture(t)
	ctx := context.Background()
	issue := f.Issue(t, "Queue")
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	id := uuid.NewString()
	_, err = tx.Exec(ctx, `INSERT INTO inbox_item(id,workspace_id,recipient_type,recipient_id,type,severity,title,issue_id)
VALUES($1,$2,'member',$3,'new_comment','info','transaction',$4)`, id, f.WorkspaceID, f.UserID, issue)
	if err != nil {
		t.Fatal(err)
	}
	var count int
	if err := tx.QueryRow(ctx, "SELECT count(*) FROM mobile_push_delivery WHERE inbox_id=$1", id).Scan(&count); err != nil || count != 1 {
		t.Fatalf("intent not atomic: %d %v", count, err)
	}
	_ = tx.Rollback(ctx)
	if err := s.Pool.QueryRow(ctx, "SELECT count(*) FROM mobile_push_delivery WHERE inbox_id=$1", id).Scan(&count); err != nil || count != 0 {
		t.Fatalf("intent survived rollback: %d %v", count, err)
	}
	id = notification(t, f, issue)
	d := deliveryFor(t, s, id)
	var wg sync.WaitGroup
	claimed := make(chan delivery, 2)
	for range 2 {
		wg.Go(func() {
			item, err := s.claim(ctx)
			if err == nil {
				claimed <- item
			}
		})
	}
	wg.Wait()
	close(claimed)
	matches := 0
	for item := range claimed {
		if item.ID == d.ID {
			matches++
			d = item
		}
	}
	if matches != 1 {
		t.Fatalf("same delivery claimed %d times", matches)
	}
	if err := s.finish(ctx, d, Result{Outcome: "retry", RetryAfter: 2 * time.Minute}); err != nil {
		t.Fatal(err)
	}
	var outcome string
	var next time.Time
	if err := s.Pool.QueryRow(ctx, "SELECT outcome,next_attempt_at FROM mobile_push_delivery WHERE id=$1", d.ID).Scan(&outcome, &next); err != nil {
		t.Fatal(err)
	}
	if outcome != "pending" || time.Until(next) < 119*time.Second {
		t.Fatal("retry not scheduled")
	}
	d.Attempts = 6
	if err := s.finish(ctx, d, Result{Outcome: "retry"}); err != nil {
		t.Fatal(err)
	}
	// Reclaimed after a worker dies, with fencing against its late completion.
	f.Exec(t, "UPDATE mobile_push_delivery SET lease_until=now()-interval '1 minute',lease_id=$2,next_attempt_at=now() WHERE id=$1", d.ID, uuid.NewString())
	reclaimed, err := s.claim(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if reclaimed.ID != d.ID {
		t.Fatal("lease was not reclaimed")
	}
	if err := s.finish(ctx, d, Result{Outcome: "accepted"}); err != nil {
		t.Fatal(err)
	}
	if err := s.Pool.QueryRow(ctx, "SELECT outcome FROM mobile_push_delivery WHERE id=$1", d.ID).Scan(&outcome); err != nil || outcome != "pending" {
		t.Fatal("old worker settled new lease")
	}
}

func TestWorkspaceQueueCleanupKeepsAccountInstallation(t *testing.T) {
	s, f, r, _ := pushFixture(t)
	issue := f.Issue(t, "Deleted workspace")
	id := notification(t, f, issue)
	_ = deliveryFor(t, s, id)
	ws, err := util.ParseUUID(f.WorkspaceID)
	if err != nil {
		t.Fatal(err)
	}
	if err := db.New(s.Pool).DeleteWorkspaceMobilePush(context.Background(), ws); err != nil {
		t.Fatal(err)
	}
	var count int
	if err := s.Pool.QueryRow(context.Background(), "SELECT count(*) FROM mobile_push_delivery WHERE inbox_id=$1", id).Scan(&count); err != nil || count != 0 {
		t.Fatalf("workspace queue survived deletion: %d %v", count, err)
	}
	if err := s.Pool.QueryRow(context.Background(), "SELECT count(*) FROM mobile_push_device WHERE id=$1", r.ID).Scan(&count); err != nil || count != 1 {
		t.Fatalf("account installation removed: %d %v", count, err)
	}
}

func TestTargetPreservesFailedRunAnchor(t *testing.T) {
	s, f, _, _ := pushFixture(t)
	issue := f.Issue(t, "Run anchor")
	id := notification(t, f, issue)
	taskID := uuid.NewString()
	f.Exec(t, `UPDATE inbox_item SET type='task_failed',details=jsonb_build_object('task_id',$2::text) WHERE id=$1`, id, taskID)
	d := deliveryFor(t, s, id)
	target, err := s.Target(context.Background(), d.ID, f.UserID)
	if err != nil || target.CommentID == nil || *target.CommentID != taskID {
		t.Fatalf("failed run anchor missing: %+v %v", target, err)
	}
}

func TestQuotaRetryScheduling(t *testing.T) {
	for _, tc := range []struct {
		name, header, outcome string
		attempts              int
		ttl, delay            time.Duration
	}{
		{"absent", "", "pending", 1, time.Hour, time.Minute},
		{"invalid", "invalid", "pending", 1, time.Hour, time.Minute},
		{"short", "15", "pending", 1, time.Hour, time.Minute},
		{"long", "180", "pending", 1, time.Hour, 3 * time.Minute},
		{"expiry before floor", "", "retry", 1, 45 * time.Second, time.Minute},
		{"expiry before provider delay", "180", "retry", 1, 2 * time.Minute, 3 * time.Minute},
		{"attempt limit", "", "retry", 6, time.Hour, 16 * time.Minute},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, f, _, _ := pushFixture(t)
			d := deliveryFor(t, s, notification(t, f, f.Issue(t, "Quota retry")))
			d.LeaseID, d.Attempts, d.ExpiresAt = uuid.NewString(), tc.attempts, time.Now().Add(tc.ttl)
			f.Exec(t, `UPDATE mobile_push_delivery SET lease_id=$2,attempts=$3,expires_at=$4 WHERE id=$1`,
				d.ID, d.LeaseID, d.Attempts, d.ExpiresAt)
			provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.Header().Set("Retry-After", tc.header)
				w.WriteHeader(http.StatusTooManyRequests)
			}))
			defer provider.Close()
			sender := FCMSender{Client: provider.Client(), Endpoint: provider.URL}
			result := sender.Send(context.Background(), d.Message)
			before := time.Now()
			if err := s.finish(context.Background(), d, result); err != nil {
				t.Fatal(err)
			}
			var outcome string
			var next time.Time
			var lease *string
			if err := s.Pool.QueryRow(context.Background(),
				"SELECT outcome,next_attempt_at,lease_id::text FROM mobile_push_delivery WHERE id=$1", d.ID,
			).Scan(&outcome, &next, &lease); err != nil {
				t.Fatal(err)
			}
			if outcome != tc.outcome || lease != nil ||
				next.Before(before.Add(tc.delay-time.Second)) || next.After(time.Now().Add(tc.delay+time.Second)) {
				t.Fatalf("outcome=%s next=%v lease=%v; want %s after %v", outcome, next, lease, tc.outcome, tc.delay)
			}
		})
	}
}
