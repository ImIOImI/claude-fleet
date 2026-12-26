package server

import (
	"crypto/sha256"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"time"

	"github.com/ImIOImI/claude-fleet/broker/internal/proto"
)

const DefaultAuthTimeout = 5 * time.Second

// authenticate reads the connection's first frame and accepts only AUTH carrying AuthToken.
func (s *Server) authenticate(c net.Conn) error {
	timeout := s.AuthTimeout
	if timeout <= 0 {
		timeout = DefaultAuthTimeout
	}
	if err := c.SetReadDeadline(time.Now().Add(timeout)); err != nil {
		return err
	}
	ft, payload, err := proto.ReadFrame(c)
	if err != nil {
		return fmt.Errorf("no AUTH: %w", err)
	}
	if ft != proto.FrameAuth {
		return fmt.Errorf("first frame %v, want AUTH", ft)
	}
	var req proto.AuthRequest
	if err := json.Unmarshal(payload, &req); err != nil {
		return errors.New("bad AUTH json")
	}
	// Hashing first keeps the compare constant-time across token lengths.
	got, want := sha256.Sum256([]byte(req.Token)), sha256.Sum256([]byte(s.AuthToken))
	if req.Token == "" || subtle.ConstantTimeCompare(got[:], want[:]) != 1 {
		return errors.New("wrong token")
	}
	return c.SetReadDeadline(time.Time{})
}
