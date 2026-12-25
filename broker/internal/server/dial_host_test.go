package server

import (
	"encoding/json"
	"net"
	"strings"
	"testing"

	"github.com/ImIOImI/claude-fleet/broker/internal/proto"
)

func TestServer_DialHost(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			_, _ = c.Write([]byte("hello"))
			_ = c.Close()
		}
	}()
	port := uint16(ln.Addr().(*net.TCPAddr).Port)

	cases := []struct {
		name  string
		req   proto.DialRequest
		ok    bool
		error string
	}{
		{"localhost", proto.DialRequest{Host: "localhost", Port: port}, true, ""},
		{"loopback ip", proto.DialRequest{Host: "127.0.0.1", Port: port}, true, ""},
		{"private refused", proto.DialRequest{Host: "10.9.9.9", Port: port}, false, "private"},
		{"link-local refused", proto.DialRequest{Host: "169.254.169.254", Port: 80}, false, "link-local"},
		{"host.docker.internal refused", proto.DialRequest{Host: "host.docker.internal", Port: 80}, false, "Docker host"},
		{"deny wins over allow", proto.DialRequest{Host: "172.30.0.1", Port: 80, Allow: []string{"172.30.0.0/16"}, Deny: []string{"172.30.0.1"}}, false, "Docker host"},
		{"bad allow", proto.DialRequest{Host: "localhost", Port: port, Allow: []string{"x"}}, false, "bad allow"},
	}
	for i, c := range cases {
		conn, cleanup := startTestServer(t)
		c.req.Channel = uint32(i + 1)
		if err := proto.WriteJSONFrame(conn, proto.FrameDial, c.req); err != nil {
			t.Fatal(err)
		}
		var resp proto.DialResponse
		if err := json.Unmarshal(expectFrame(t, conn, proto.FrameDialed), &resp); err != nil {
			t.Fatal(err)
		}
		if resp.OK != c.ok || resp.Channel != c.req.Channel || !strings.Contains(resp.Error, c.error) {
			t.Fatalf("%s: %+v", c.name, resp)
		}
		if c.ok && !readUntilFrameContains(t, conn, proto.FrameOutput, []byte("hello")) {
			t.Fatalf("%s: no relayed bytes", c.name)
		}
		cleanup()
	}
}
