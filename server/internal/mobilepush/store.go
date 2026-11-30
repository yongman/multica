package mobilepush

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"time"

	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
)

var ErrConflict = errors.New("installation ownership or generation conflict")

type Service struct {
	Pool   *pgxpool.Pool
	Config Config
	Sender Sender
}

type Registration struct {
	ID           string `json:"installation_id"`
	Secret       string `json:"secret"`
	Generation   int64  `json:"generation"`
	BindingID    string `json:"binding_id"`
	Token        string `json:"token"`
	ProjectID    string `json:"project_id"`
	BackendID    string `json:"backend_id"`
	Package      string `json:"package_name"`
	RevokeTicket string `json:"revocation_ticket,omitempty"`
}

func hash(secret string) string {
	sum := sha256.Sum256([]byte(secret))
	return hex.EncodeToString(sum[:])
}

func (s *Service) Register(ctx context.Context, user string, r Registration) error {
	tag, err := s.Pool.Exec(ctx, `
INSERT INTO mobile_push_device(id,secret_hash,generation,binding_id,user_id,token,package_name)
VALUES($1,$2,$3,$4,$5,$6,$7)
ON CONFLICT(id) DO UPDATE SET generation=EXCLUDED.generation,
 binding_id=EXCLUDED.binding_id,user_id=EXCLUDED.user_id,token=EXCLUDED.token,
 package_name=EXCLUDED.package_name,revoked=false,updated_at=now()
WHERE mobile_push_device.secret_hash=EXCLUDED.secret_hash AND
 (mobile_push_device.generation<EXCLUDED.generation OR
  (mobile_push_device.generation=EXCLUDED.generation AND NOT mobile_push_device.revoked
   AND mobile_push_device.user_id=EXCLUDED.user_id
   AND mobile_push_device.binding_id=EXCLUDED.binding_id))`,
		r.ID, hash(r.Secret), r.Generation, r.BindingID, user, r.Token, r.Package)
	var pgerr *pgconn.PgError
	if errors.As(err, &pgerr) && pgerr.Code == "23505" {
		return ErrConflict
	}
	if err == nil && tag.RowsAffected() == 0 {
		return ErrConflict
	}
	return err
}

// Revoke needs only the installation capability, so an offline logout can be
// retried after its account credential was deleted. The tombstone also defeats
// an older registration request that reaches the server after this request.
func (s *Service) Revoke(ctx context.Context, r Registration, allowCreate bool) error {
	tag, err := s.Pool.Exec(ctx, `
INSERT INTO mobile_push_device(id,secret_hash,generation,revoked)
SELECT $1::uuid,$2::text,$3::bigint,true
WHERE $4::boolean OR EXISTS (
 SELECT 1 FROM mobile_push_device WHERE id=$1 AND secret_hash=$2)
ON CONFLICT(id) DO UPDATE SET generation=EXCLUDED.generation,revoked=true,
 token=NULL,binding_id=NULL,user_id=NULL,updated_at=now()
WHERE mobile_push_device.secret_hash=EXCLUDED.secret_hash
 AND mobile_push_device.generation<=EXCLUDED.generation`,
		r.ID, hash(r.Secret), r.Generation, allowCreate)
	if err == nil && tag.RowsAffected() == 0 {
		return ErrConflict
	}
	return err
}

type Target struct {
	WorkspaceID string  `json:"workspace_id"`
	Workspace   string  `json:"workspace"`
	IssueID     string  `json:"issue_id"`
	CommentID   *string `json:"comment_id"`
}

const visibleTarget = `
 JOIN inbox_item i ON i.id=q.inbox_id
 JOIN issue iss ON iss.id=i.issue_id AND iss.workspace_id=i.workspace_id
 JOIN workspace w ON w.id=i.workspace_id
 JOIN member mem ON mem.workspace_id=i.workspace_id AND mem.user_id=i.recipient_id
 WHERE i.recipient_type='member'
 AND NOT EXISTS (
  SELECT 1 FROM project p WHERE p.id=iss.project_id AND p.visibility='private'
  AND NOT EXISTS(SELECT 1 FROM project_member pm WHERE pm.project_id=p.id AND pm.user_id=i.recipient_id))
`

func (s *Service) Target(ctx context.Context, deliveryID, user string) (Target, error) {
	var t Target
	err := s.Pool.QueryRow(ctx, `
SELECT w.id::text,w.slug,iss.id::text,COALESCE(
 NULLIF(i.details->>'comment_id',''),
 CASE WHEN i.type='task_failed' THEN NULLIF(i.details->>'task_id','') END)
FROM mobile_push_delivery q`+visibleTarget+`
AND q.id=$1 AND i.recipient_id=$2 AND q.expires_at>now()`,
		deliveryID, user).Scan(&t.WorkspaceID, &t.Workspace, &t.IssueID, &t.CommentID)
	return t, err
}

type delivery struct {
	Message
	DeviceID, LeaseID string
	Attempts          int
}

func (s *Service) claim(ctx context.Context) (delivery, error) {
	var d delivery
	err := s.Pool.QueryRow(ctx, `
UPDATE mobile_push_delivery SET lease_id=gen_random_uuid(),lease_until=now()+interval '1 minute',attempts=attempts+1
WHERE id=(SELECT id FROM mobile_push_delivery
 WHERE outcome='pending' AND next_attempt_at<=now() AND (lease_until IS NULL OR lease_until<now())
 ORDER BY next_attempt_at LIMIT 1 FOR UPDATE SKIP LOCKED)
RETURNING id::text,device_id::text,generation,binding_id::text,expires_at,lease_id::text,attempts`,
	).Scan(&d.ID, &d.DeviceID, &d.Generation, &d.BindingID, &d.ExpiresAt, &d.LeaseID, &d.Attempts)
	return d, err
}

func (s *Service) finish(ctx context.Context, d delivery, result Result) error {
	delay := max(result.RetryAfter, time.Duration(1<<min(d.Attempts, 8))*15*time.Second)
	if (result.Outcome == "retry" || result.Outcome == "configuration") && d.Attempts < 6 && time.Now().Add(delay).Before(d.ExpiresAt) {
		result.Outcome = "pending"
	}
	_, err := s.Pool.Exec(ctx, `
UPDATE mobile_push_delivery SET outcome=$3,provider_id=NULLIF($4,''),lease_id=NULL,lease_until=NULL,
 next_attempt_at=now()+($5 * interval '1 second')
WHERE id=$1 AND lease_id=$2`, d.ID, d.LeaseID, result.Outcome, result.ProviderID, delay.Seconds())
	return err
}
