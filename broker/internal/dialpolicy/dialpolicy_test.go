package dialpolicy

import (
	"context"
	"errors"
	"net/netip"
	"testing"
)

type fakeEnv struct {
	names map[string][]netip.Addr
	host  []netip.Addr
	looks int
}

func (f *fakeEnv) LookupNetIP(_ context.Context, host string) ([]netip.Addr, error) {
	f.looks++
	a, ok := f.names[host]
	if !ok {
		return nil, errors.New("no such host")
	}
	return a, nil
}

func (f *fakeEnv) HostAddrs(context.Context) []netip.Addr { return f.host }

func addrs(s ...string) []netip.Addr {
	out := make([]netip.Addr, len(s))
	for i, x := range s {
		out[i] = netip.MustParseAddr(x)
	}
	return out
}

func TestCheck(t *testing.T) {
	allow, err := ParseAllow([]string{"172.30.0.0/16", "fd00:1::/64"})
	if err != nil {
		t.Fatal(err)
	}
	deny := addrs("172.17.0.1", "172.30.0.1")
	cases := []struct {
		addr string
		ok   bool
	}{
		{"127.0.0.1", true},
		{"127.5.5.5", true},
		{"::1", true},
		{"::ffff:127.0.0.1", true},
		{"172.30.0.5", true},       // owned network
		{"fd00:1::5", true},        // owned v6 network
		{"172.30.0.1", false},      // owned network's gateway = host
		{"172.17.0.1", false},      // default gateway
		{"8.8.8.8", true},          // public
		{"2606:4700::1111", true},  // public v6
		{"10.0.0.5", false},        // RFC1918
		{"192.168.1.1", false},     // RFC1918
		{"172.18.0.2", false},      // another workspace's bridge
		{"::ffff:10.0.0.5", false}, // mapped private
		{"fd12::1", false},         // ULA not allowed
		{"100.64.0.1", false},      // CGNAT
		{"169.254.169.254", false}, // link-local / metadata
		{"fe80::1", false},         // v6 link-local
		{"224.0.0.1", false},       // multicast
		{"ff02::1", false},         // v6 multicast
		{"0.0.0.0", false},         // unspecified
		{"::", false},              // v6 unspecified
		{"0.1.2.3", false},         // this-network
		{"198.18.0.1", false},      // benchmark
		{"240.0.0.1", false},       // reserved
		{"255.255.255.255", false}, // broadcast
		{"64:ff9b::a00:5", false},  // NAT64 of 10.0.0.5
		{"64:ff9b::808:808", true}, // NAT64 of 8.8.8.8
		{"2002:a00:5::1", false},   // 6to4
	}
	for _, c := range cases {
		err := Check(netip.MustParseAddr(c.addr), allow, deny)
		if (err == nil) != c.ok {
			t.Errorf("%s: ok=%v want %v (err=%v)", c.addr, err == nil, c.ok, err)
		}
	}
}

func TestParseAllowRejectsGarbage(t *testing.T) {
	if _, err := ParseAllow([]string{"10.0.0.0/8", "nope"}); err == nil {
		t.Fatal("expected error")
	}
}

func TestResolve(t *testing.T) {
	allow, _ := ParseAllow([]string{"172.30.0.0/16"})
	env := &fakeEnv{
		names: map[string][]netip.Addr{
			"app":         addrs("172.30.0.7"),
			"example.com": addrs("93.184.216.34"),
			"rebind":      addrs("10.1.1.1"),
			"mixed":       addrs("10.1.1.1", "93.184.216.34"),
			"hostgw":      addrs("192.168.65.254"),
		},
		host: addrs("172.17.0.1", "192.168.65.254"),
	}
	cases := []struct {
		host string
		want string // "" = refused
	}{
		{"localhost", "127.0.0.1"},
		{"LOCALHOST", "127.0.0.1"},
		{"127.0.0.1", "127.0.0.1"},
		{"[::1]", "::1"},
		{"app", "172.30.0.7"},
		{"example.com", "93.184.216.34"},
		{"example.com.", "93.184.216.34"},
		{"rebind", ""},
		{"mixed", "93.184.216.34"},
		{"hostgw", ""},
		{"host.docker.internal", ""},
		{"Gateway.Docker.Internal", ""},
		{"172.17.0.1", ""},
		{"unknown", ""},
		{"", ""},
	}
	for _, c := range cases {
		got, err := Resolve(context.Background(), env, c.host, allow, nil)
		if c.want == "" {
			if err == nil {
				t.Errorf("%q: expected refusal, got %s", c.host, got)
			}
			continue
		}
		if err != nil || got.String() != c.want {
			t.Errorf("%q: got %v, %v; want %s", c.host, got, err, c.want)
		}
	}
}

func TestResolveLooksUpOnce(t *testing.T) {
	env := &fakeEnv{names: map[string][]netip.Addr{"example.com": addrs("93.184.216.34")}}
	if _, err := Resolve(context.Background(), env, "example.com", nil, nil); err != nil {
		t.Fatal(err)
	}
	if env.looks != 1 {
		t.Fatalf("looked up %d times", env.looks)
	}
}

func TestParseRouteGateways(t *testing.T) {
	route := "Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT\n" +
		"eth0\t00000000\t010011AC\t0003\t0\t0\t0\t00000000\t0\t0\t0\n" +
		"eth0\t000011AC\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0\n"
	got := ParseRouteGateways(route)
	if len(got) != 1 || got[0].String() != "172.17.0.1" {
		t.Fatalf("got %v", got)
	}
	v6 := "00000000000000000000000000000000 00 00000000000000000000000000000000 00 fe800000000000000000000000000001 00000400 00000001 00000000 00000003 eth0\n" +
		"fd000001000000000000000000000000 40 00000000000000000000000000000000 00 00000000000000000000000000000000 00000100 00000001 00000000 00000001 eth0\n"
	g6 := ParseIPv6RouteGateways(v6)
	if len(g6) != 1 || g6[0].String() != "fe80::1" {
		t.Fatalf("got %v", g6)
	}
}
