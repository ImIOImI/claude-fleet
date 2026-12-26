package server

import (
	"context"
	"errors"
	"io"
	"net"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/ImIOImI/claude-fleet/broker/internal/proto"
	"github.com/ImIOImI/claude-fleet/broker/internal/session"
)

const testToken = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"

// serveAuth runs a Server with token on ln and returns a dial func.
func serveAuth(t *testing.T, ln net.Listener, token string, timeout time.Duration) {
	t.Helper()
	mgr := session.NewManager(session.ManagerConfig{ClaudeExec: "/bin/cat", RingBufBytes: 1024})
	srv := New(mgr)
	srv.AuthToken, srv.AuthTimeout = token, timeout
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- srv.Serve(ctx, ln) }()
	t.Cleanup(func() {
		cancel()
		_ = ln.Close()
		mgr.CloseAll()
		<-done
	})
}

func tcpBroker(t *testing.T, token string, timeout time.Duration) string {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	serveAuth(t, ln, token, timeout)
	return ln.Addr().String()
}

func dialTCP(t *testing.T, addr string) net.Conn {
	t.Helper()
	c, err := net.Dial("tcp", addr)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = c.Close() })
	return c
}

func listOK(t *testing.T, c net.Conn) {
	t.Helper()
	if err := proto.WriteJSONFrame(c, proto.FrameList, struct{}{}); err != nil {
		t.Fatal(err)
	}
	expectFrame(t, c, proto.FrameSessions)
}

// expectDropped asserts the broker closes c without answering.
func expectDropped(t *testing.T, c net.Conn, within time.Duration) {
	t.Helper()
	_ = c.SetReadDeadline(time.Now().Add(within))
	ft, _, err := proto.ReadFrame(c)
	if err == nil {
		t.Fatalf("got %v frame, want the connection closed", ft)
	}
	var ne net.Error
	if errors.As(err, &ne) && ne.Timeout() {
		t.Fatalf("connection still open after %v", within)
	}
	if !errors.Is(err, io.EOF) && !errors.Is(err, io.ErrUnexpectedEOF) && !errors.Is(err, net.ErrClosed) {
		var oe *net.OpError
		if !errors.As(err, &oe) {
			t.Fatalf("read: %v", err)
		}
	}
}

func TestAuthOK(t *testing.T) {
	c := dialTCP(t, tcpBroker(t, testToken, time.Second))
	if err := proto.WriteJSONFrame(c, proto.FrameAuth, proto.AuthRequest{Token: testToken}); err != nil {
		t.Fatal(err)
	}
	listOK(t, c)
	// Past the AUTH deadline the connection stays usable.
	time.Sleep(1200 * time.Millisecond)
	listOK(t, c)
}

func TestAuthWrongToken(t *testing.T) {
	c := dialTCP(t, tcpBroker(t, testToken, time.Second))
	_ = proto.WriteJSONFrame(c, proto.FrameAuth, proto.AuthRequest{Token: testToken[:63] + "0"})
	_ = proto.WriteJSONFrame(c, proto.FrameList, struct{}{})
	expectDropped(t, c, 2*time.Second)
}

func TestAuthMissingToken(t *testing.T) {
	for name, payload := range map[string][]byte{"empty object": []byte(`{}`), "empty token": []byte(`{"token":""}`), "not json": []byte(`nope`), "no payload": nil} {
		t.Run(name, func(t *testing.T) {
			c := dialTCP(t, tcpBroker(t, testToken, time.Second))
			_ = proto.WriteFrame(c, proto.FrameAuth, payload)
			_ = proto.WriteJSONFrame(c, proto.FrameList, struct{}{})
			expectDropped(t, c, 2*time.Second)
		})
	}
}

func TestAuthNonAuthFirstFrame(t *testing.T) {
	c := dialTCP(t, tcpBroker(t, testToken, time.Second))
	_ = proto.WriteJSONFrame(c, proto.FrameList, struct{}{})
	_ = proto.WriteJSONFrame(c, proto.FrameAuth, proto.AuthRequest{Token: testToken})
	expectDropped(t, c, 2*time.Second)
}

func TestAuthTimeout(t *testing.T) {
	addr := tcpBroker(t, testToken, 200*time.Millisecond)
	silent := dialTCP(t, addr)
	expectDropped(t, silent, 2*time.Second)

	late := dialTCP(t, addr)
	time.Sleep(400 * time.Millisecond)
	_ = proto.WriteJSONFrame(late, proto.FrameAuth, proto.AuthRequest{Token: testToken})
	_ = proto.WriteJSONFrame(late, proto.FrameList, struct{}{})
	expectDropped(t, late, 2*time.Second)
}

// A silent unauthenticated conn must not block others.
func TestAuthDoesNotBlockAccept(t *testing.T) {
	addr := tcpBroker(t, testToken, 5*time.Second)
	_ = dialTCP(t, addr)
	c := dialTCP(t, addr)
	_ = proto.WriteJSONFrame(c, proto.FrameAuth, proto.AuthRequest{Token: testToken})
	listOK(t, c)
}

func TestNoTokenServesUnauthenticated(t *testing.T) {
	c := dialTCP(t, tcpBroker(t, "", time.Second))
	listOK(t, c)
	// A host that knows a token may still send AUTH to a broker without one.
	_ = proto.WriteJSONFrame(c, proto.FrameAuth, proto.AuthRequest{Token: testToken})
	listOK(t, c)
}

func TestUnixSocketWithoutToken(t *testing.T) {
	path := filepath.Join(t.TempDir(), "broker.sock")
	ln, err := net.Listen("unix", path)
	if err != nil {
		t.Fatal(err)
	}
	_ = os.Chmod(path, 0o666)
	serveAuth(t, ln, "", time.Second)
	c, err := net.Dial("unix", path)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	listOK(t, c)
}
