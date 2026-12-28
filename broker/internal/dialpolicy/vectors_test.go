package dialpolicy

import (
	"encoding/json"
	"net/netip"
	"os"
	"testing"
)

// Same vectors as fleet-gatekeeper's classify tests, so the two can't drift.
func TestSharedAddressClasses(t *testing.T) {
	b, err := os.ReadFile("../../../testdata/address-classes.json")
	if err != nil {
		t.Fatal(err)
	}
	var doc struct {
		Vectors []struct{ Addr, Class, Kind string }
	}
	if err := json.Unmarshal(b, &doc); err != nil {
		t.Fatal(err)
	}
	if len(doc.Vectors) == 0 {
		t.Fatal("no vectors")
	}
	for _, v := range doc.Vectors {
		a, err := netip.ParseAddr(v.Addr)
		if err != nil {
			t.Fatalf("%s: %v", v.Addr, err)
		}
		want := v.Kind == "loopback" || v.Class == "internet"
		if got := Check(a, nil, nil) == nil; got != want {
			t.Errorf("Check(%s) allowed=%v, vector says class=%s kind=%s", v.Addr, got, v.Class, v.Kind)
		}
	}
}
