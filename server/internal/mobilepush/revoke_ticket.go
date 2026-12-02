package mobilepush

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"strconv"
	"strings"
	"time"
)

// Revoke tickets authorize only creating a tombstone before the first device
// registration commits. They are purpose-separated MACs, never login JWTs.
func RevokeTicket(key []byte, now time.Time) string {
	expiry := strconv.FormatInt(now.Add(time.Hour).Unix(), 10)
	mac := hmac.New(sha256.New, key)
	mac.Write([]byte("mobile-push-revoke:" + expiry))
	return expiry + "." + base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
}

func ValidRevokeTicket(key []byte, ticket string, now time.Time) bool {
	expiry, signature, ok := strings.Cut(ticket, ".")
	if !ok || len(ticket) > 128 {
		return false
	}
	seconds, err := strconv.ParseInt(expiry, 10, 64)
	if err != nil || seconds <= now.Unix() {
		return false
	}
	got, err := base64.RawURLEncoding.DecodeString(signature)
	if err != nil {
		return false
	}
	mac := hmac.New(sha256.New, key)
	mac.Write([]byte("mobile-push-revoke:" + expiry))
	return hmac.Equal(got, mac.Sum(nil))
}
