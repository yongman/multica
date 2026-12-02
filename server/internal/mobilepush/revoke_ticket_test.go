package mobilepush

import (
	"strings"
	"testing"
	"time"
)

func TestRevokeTicketScopeAndExpiry(t *testing.T) {
	now := time.Now()
	key := []byte("synthetic-test-signing-key")
	ticket := RevokeTicket(key, now)
	if !ValidRevokeTicket(key, ticket, now) || strings.Count(ticket, ".") != 1 {
		t.Fatal("valid scoped ticket rejected or resembles a login JWT")
	}
	if ValidRevokeTicket(key, ticket, now.Add(time.Hour)) ||
		ValidRevokeTicket([]byte("another-key"), ticket, now) ||
		ValidRevokeTicket(key, "99999999999."+strings.Split(ticket, ".")[1], now) ||
		ValidRevokeTicket(key, "", now) {
		t.Fatal("invalid or expired ticket accepted")
	}
}
