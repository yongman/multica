package main

import (
	"context"
	"math/rand/v2"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

func TestMobilePushRenumberRollback(t *testing.T) {
	t.Parallel()
	versions := []string{
		"764_mobile_push",
		"765_mobile_push_token",
		"766_mobile_push_recipient",
		"767_mobile_push_pending",
		"768_mobile_push_dedupe",
	}
	legacyVersions := []string{
		"685_mobile_push",
		"686_mobile_push_token",
		"687_mobile_push_recipient",
		"688_mobile_push_pending",
		"689_mobile_push_dedupe",
	}
	upFiles := realMigrationFiles(t, versions, "up")
	downFiles := realMigrationFiles(t, versions, "down")
	slices.Reverse(downFiles)

	// The legacy scripts used bare CREATE statements. Replaying them catches
	// both missing objects hidden by the ledger and stray new objects that
	// prevent a partially migrated old installation from finishing its upgrade.
	legacyDir := t.TempDir()
	legacyFiles := make([]string, len(legacyVersions))
	legacyCreate := strings.NewReplacer("CREATE OR REPLACE ", "CREATE ", " IF NOT EXISTS ", " ")
	for i, version := range legacyVersions {
		sql, err := os.ReadFile(upFiles[i])
		if err != nil {
			t.Fatal(err)
		}
		legacyFiles[i] = filepath.Join(legacyDir, version+".up.sql")
		if err := os.WriteFile(legacyFiles[i], []byte(legacyCreate.Replace(string(sql))), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	for _, tc := range []struct {
		name        string
		legacyCount int
	}{
		{name: "fresh"},
		{name: "legacy_partial", legacyCount: 2},
		{name: "legacy_complete", legacyCount: len(legacyVersions)},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
			defer cancel()
			schema := createScratchSchema(t, ctx, openTestPool(t), "mobile_push_renumber_")
			pool := openTestPoolWithSearchPath(t, schema)
			if _, err := pool.Exec(ctx, `CREATE TABLE inbox_item (
				id uuid PRIMARY KEY, recipient_type text, issue_id uuid, recipient_id uuid
			)`); err != nil {
				t.Fatal(err)
			}
			lockKey := int64(rand.Uint64()&0x7fffffffffffffff) | 1
			run := func(direction string, files []string) {
				t.Helper()
				if err := runMigrations(ctx, pool, runOptions{
					Direction:             direction,
					Files:                 files,
					SchemaMigrationsTable: schema + ".schema_migrations",
					AdvisoryLockKey:       lockKey,
					Hooks:                 hooksForDirection(direction),
					Conditions:            conditionsForDirection(direction),
				}); err != nil {
					t.Fatalf("migrate %s: %v", direction, err)
				}
			}
			assertLedger := func(want []string) {
				t.Helper()
				var got []string
				if err := pool.QueryRow(ctx, `SELECT array_agg(version ORDER BY version) FROM schema_migrations`).Scan(&got); err != nil {
					t.Fatal(err)
				}
				if !slices.Equal(got, want) {
					t.Fatalf("migration history = %v, want %v", got, want)
				}
			}

			run("up", legacyFiles[:tc.legacyCount])
			var originalRows string
			if tc.legacyCount > 0 {
				if _, err := pool.Exec(ctx, `
					INSERT INTO mobile_push_device (id, secret_hash, generation, binding_id, user_id, token) VALUES
					('00000000-0000-0000-0000-000000000001', 'fixture', 1, '00000000-0000-0000-0000-000000000002',
					 '00000000-0000-0000-0000-000000000003', 'fixture');
					INSERT INTO inbox_item VALUES
					('00000000-0000-0000-0000-000000000004', 'member', '00000000-0000-0000-0000-000000000005',
					 '00000000-0000-0000-0000-000000000003')
				`); err != nil {
					t.Fatal(err)
				}
				originalRows = mobilePushRows(t, ctx, pool)
			}
			originalObjects := mobilePushObjectOIDs(t, ctx, pool)

			run("up", upFiles)
			run("up", upFiles)
			for _, oid := range mobilePushObjectOIDs(t, ctx, pool) {
				if oid == 0 {
					t.Fatal("mobile push object missing after upgrade")
				}
			}
			assertLedger(append(slices.Clone(legacyVersions[:tc.legacyCount]), versions...))

			run("down", downFiles)
			run("down", downFiles)
			assertLedger(legacyVersions[:tc.legacyCount])
			if got := mobilePushObjectOIDs(t, ctx, pool); !slices.Equal(got, originalObjects) {
				t.Fatalf("object OIDs after rollback = %v, want original %v", got, originalObjects)
			}
			if tc.legacyCount > 0 {
				run("up", legacyFiles)
				assertLedger(legacyVersions)
				if got := mobilePushRows(t, ctx, pool); got != originalRows {
					t.Fatalf("push rows after legacy up = %s, want %s", got, originalRows)
				}
			}
		})
	}
}

func mobilePushObjectOIDs(t *testing.T, ctx context.Context, pool *pgxpool.Pool) []uint32 {
	t.Helper()
	var oids []uint32
	if err := pool.QueryRow(ctx, `SELECT ARRAY[
		coalesce(to_regclass('mobile_push_device')::oid, 0),
		coalesce(to_regclass('mobile_push_delivery')::oid, 0),
		coalesce(to_regprocedure('enqueue_mobile_push()')::oid, 0),
		coalesce((SELECT oid FROM pg_trigger WHERE tgrelid = 'inbox_item'::regclass AND tgname = 'inbox_mobile_push'), 0),
		coalesce(to_regclass('mobile_push_token')::oid, 0),
		coalesce(to_regclass('mobile_push_recipient')::oid, 0),
		coalesce(to_regclass('mobile_push_pending')::oid, 0),
		coalesce(to_regclass('mobile_push_dedupe')::oid, 0)
	]`).Scan(&oids); err != nil {
		t.Fatal(err)
	}
	return oids
}

func mobilePushRows(t *testing.T, ctx context.Context, pool *pgxpool.Pool) string {
	t.Helper()
	var rows string
	if err := pool.QueryRow(ctx, `SELECT jsonb_build_array(to_jsonb(device), to_jsonb(delivery))::text
		FROM mobile_push_device AS device
		JOIN mobile_push_delivery AS delivery ON delivery.device_id = device.id`).Scan(&rows); err != nil {
		t.Fatal(err)
	}
	return rows
}
