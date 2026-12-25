// Package dialpolicy decides which address a DIAL {host} may reach from
// inside the workspace container: loopback, the caller's allowed subnets, or
// public unicast. Never the Docker host (default gateway, host.docker.internal,
// an owned network's gateway), other private ranges, link-local, multicast or
// unspecified.
package dialpolicy

import (
	"bufio"
	"context"
	"encoding/hex"
	"errors"
	"fmt"
	"net/netip"
	"os"
	"strings"
)

// Env supplies the container facts the policy depends on; tests fake it.
type Env interface {
	LookupNetIP(ctx context.Context, host string) ([]netip.Addr, error)
	// HostAddrs are addresses that reach the Docker host: default gateways
	// and whatever host.docker.internal resolves to.
	HostAddrs(ctx context.Context) []netip.Addr
}

var blockedNames = map[string]bool{
	"host.docker.internal":    true,
	"gateway.docker.internal": true,
}

var (
	cgnat       = netip.MustParsePrefix("100.64.0.0/10")
	thisNet     = netip.MustParsePrefix("0.0.0.0/8")
	ietfProto   = netip.MustParsePrefix("192.0.0.0/24")
	benchmark   = netip.MustParsePrefix("198.18.0.0/15")
	reserved    = netip.MustParsePrefix("240.0.0.0/4")
	nat64       = netip.MustParsePrefix("64:ff9b::/96")
	sixToFour   = netip.MustParsePrefix("2002::/16")
	v4Compat    = netip.MustParsePrefix("::/96")
	nonPublicV4 = []netip.Prefix{cgnat, thisNet, ietfProto, benchmark, reserved}
)

// ParseAllow parses CIDRs; an invalid entry fails the whole request so a
// typo never silently narrows or widens the policy.
func ParseAllow(cidrs []string) ([]netip.Prefix, error) {
	out := make([]netip.Prefix, 0, len(cidrs))
	for _, c := range cidrs {
		p, err := netip.ParsePrefix(strings.TrimSpace(c))
		if err != nil {
			return nil, fmt.Errorf("bad allow cidr %q", c)
		}
		out = append(out, p.Masked())
	}
	return out, nil
}

// Check reports why addr may not be dialed, or nil when it may.
func Check(addr netip.Addr, allow []netip.Prefix, deny []netip.Addr) error {
	addr = addr.Unmap().WithZone("")
	if !addr.IsValid() {
		return errors.New("invalid address")
	}
	if addr.IsLoopback() {
		return nil
	}
	for _, d := range deny {
		if d.Unmap().WithZone("") == addr {
			return fmt.Errorf("%s reaches the Docker host", addr)
		}
	}
	for _, p := range allow {
		if p.Contains(addr) {
			return nil
		}
	}
	switch {
	case addr.IsUnspecified():
		return fmt.Errorf("%s is unspecified", addr)
	case addr.IsMulticast():
		return fmt.Errorf("%s is multicast", addr)
	case addr.IsLinkLocalUnicast(), addr.IsLinkLocalMulticast():
		return fmt.Errorf("%s is link-local", addr)
	case addr.IsPrivate():
		return fmt.Errorf("%s is a private address outside this workspace's networks", addr)
	case !addr.IsGlobalUnicast():
		return fmt.Errorf("%s is not a public address", addr)
	}
	if addr.Is4() {
		for _, p := range nonPublicV4 {
			if p.Contains(addr) {
				return fmt.Errorf("%s is not a public address", addr)
			}
		}
		return nil
	}
	if nat64.Contains(addr) || v4Compat.Contains(addr) {
		b := addr.As16()
		return Check(netip.AddrFrom4([4]byte{b[12], b[13], b[14], b[15]}), allow, deny)
	}
	if sixToFour.Contains(addr) {
		return fmt.Errorf("%s is a 6to4 address", addr)
	}
	return nil
}

// Resolve resolves host once inside the container and returns the first
// address the policy allows. The caller dials that address, never the name,
// so a second lookup can't swap the target.
func Resolve(ctx context.Context, env Env, host string, allowNets []netip.Prefix, deny []netip.Addr) (netip.Addr, error) {
	host = strings.TrimSuffix(strings.Trim(strings.TrimSpace(host), "[]"), ".")
	if host == "" {
		return netip.Addr{}, errors.New("empty host")
	}
	if blockedNames[strings.ToLower(host)] {
		return netip.Addr{}, fmt.Errorf("%s reaches the Docker host", host)
	}
	var addrs []netip.Addr
	if a, err := netip.ParseAddr(host); err == nil {
		addrs = []netip.Addr{a}
	} else if strings.EqualFold(host, "localhost") {
		addrs = []netip.Addr{netip.MustParseAddr("127.0.0.1")}
	} else {
		addrs, err = env.LookupNetIP(ctx, host)
		if err != nil {
			return netip.Addr{}, err
		}
		if len(addrs) == 0 {
			return netip.Addr{}, fmt.Errorf("%s did not resolve", host)
		}
	}
	denyAll := append(append([]netip.Addr{}, deny...), env.HostAddrs(ctx)...)
	var first error
	for _, a := range addrs {
		err := Check(a, allowNets, denyAll)
		if err == nil {
			return a.Unmap().WithZone(""), nil
		}
		if first == nil {
			first = err
		}
	}
	return netip.Addr{}, first
}

// ParseRouteGateways extracts non-zero gateways from /proc/net/route
// (IPv4, little-endian hex) content.
func ParseRouteGateways(content string) []netip.Addr {
	var out []netip.Addr
	sc := bufio.NewScanner(strings.NewReader(content))
	first := true
	for sc.Scan() {
		if first {
			first = false
			continue
		}
		f := strings.Fields(sc.Text())
		if len(f) < 3 || len(f[2]) != 8 {
			continue
		}
		b, err := hex.DecodeString(f[2])
		if err != nil {
			continue
		}
		a := netip.AddrFrom4([4]byte{b[3], b[2], b[1], b[0]})
		if !a.IsUnspecified() {
			out = append(out, a)
		}
	}
	return out
}

// ParseIPv6RouteGateways extracts non-zero next hops from /proc/net/ipv6_route.
func ParseIPv6RouteGateways(content string) []netip.Addr {
	var out []netip.Addr
	sc := bufio.NewScanner(strings.NewReader(content))
	for sc.Scan() {
		f := strings.Fields(sc.Text())
		if len(f) < 5 || len(f[4]) != 32 {
			continue
		}
		b, err := hex.DecodeString(f[4])
		if err != nil {
			continue
		}
		var a16 [16]byte
		copy(a16[:], b)
		a := netip.AddrFrom16(a16)
		if !a.IsUnspecified() {
			out = append(out, a)
		}
	}
	return out
}

// System is the real container Env.
type System struct {
	Lookup func(ctx context.Context, network, host string) ([]netip.Addr, error)
}

func (s System) LookupNetIP(ctx context.Context, host string) ([]netip.Addr, error) {
	return s.Lookup(ctx, "ip", host)
}

func (s System) HostAddrs(ctx context.Context) []netip.Addr {
	var out []netip.Addr
	if b, err := os.ReadFile("/proc/net/route"); err == nil {
		out = append(out, ParseRouteGateways(string(b))...)
	}
	if b, err := os.ReadFile("/proc/net/ipv6_route"); err == nil {
		out = append(out, ParseIPv6RouteGateways(string(b))...)
	}
	for name := range blockedNames {
		if addrs, err := s.Lookup(ctx, "ip", name); err == nil {
			out = append(out, addrs...)
		}
	}
	return out
}
