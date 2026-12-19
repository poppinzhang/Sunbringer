package tailnet

import (
	"context"
	"crypto/sha256"
	"encoding/base32"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"tailscale.com/client/tailscale/apitype"
	"tailscale.com/ipn"
	"tailscale.com/ipn/ipnstate"
	"tailscale.com/tailcfg"
	"tailscale.com/types/key"
	"tailscale.com/types/views"
)

func TestDiscoverOwnUntaggedAndTaggedPeers(t *testing.T) {
	empty := views.SliceOf([]string{})
	team := views.SliceOf([]string{serviceTag})
	other := views.SliceOf([]string{"tag:other"})
	multi := views.SliceOf([]string{"tag:other", serviceTag})
	for _, tc := range []struct {
		name       string
		self, user tailcfg.UserID
		tags       *views.Slice[string]
		want       bool
	}{
		{"personal", 100, 100, nil, true},
		{"empty tags", 100, 100, &empty, true},
		{"other account", 100, 200, nil, false},
		{"unknown owner", 100, 0, nil, false},
		{"both unknown", 0, 0, nil, false},
		{"unrelated tag", 100, 100, &other, false},
		{"team", 100, 200, &team, true},
		{"multiple tags", 100, 200, &multi, true},
		{"team without personal identity", 0, 200, &team, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			peer := taggedPeer("host", "100.64.0.8")
			peer.UserID, peer.Tags = tc.user, tc.tags
			self := &ipnstate.PeerStatus{ID: "phone", UserID: tc.self}
			var calls atomic.Int32
			f := &fakeNode{
				state: ipnstate.Status{
					BackendState: ipn.Running.String(),
					Self:         self,
					Peer:         map[key.NodePublic]*ipnstate.PeerStatus{key.NewNode().Public(): peer},
				},
				dial: func(context.Context, netip.AddrPort, routeIdentity) (net.Conn, error) {
					calls.Add(1)
					return nil, errPeer
				},
			}
			fakeSession(t, t.TempDir(), ipn.DefaultControlURL, f)
			check := func(want bool) {
				t.Helper()
				if _, err := Discover(); err != nil {
					t.Fatal(err)
				}
				if called := calls.Swap(0) > 0; called != want {
					t.Fatalf("dialed %v, want %v for %s", called, want, tc.name)
				}
			}
			check(tc.want)
			if !tc.want {
				return
			}
			if !peer.IsTagged() {
				self.Tags = &team
				check(false)
				self.Tags = nil
			}
			peer.ShareeNode = true
			check(false)
			peer.ShareeNode = false
			peer.AltSharerUserID = 300
			check(false)
			peer.AltSharerUserID = 0
			peer.Expired = true
			check(false)
			peer.Expired = false
			peer.InNetworkMap = false
			check(false)
		})
	}
}

func TestPinnedRouteRequiresOriginalOwnerOrTag(t *testing.T) {
	const control = "https://control.example"
	dir := t.TempDir()
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == descriptorPath {
			fmt.Fprint(w, `{"environmentId":"env","label":"Host","serverVersion":"1","platform":{"os":"linux","arch":"x64"},"capabilities":{}}`)
			return
		}
		fmt.Fprint(w, "ok")
	}))
	defer upstream.Close()
	self := &ipnstate.PeerStatus{ID: "phone", UserID: 100}
	peer := taggedPeer("host", "100.64.0.8")
	peer.UserID = 200
	team := peer.Tags
	f := &fakeNode{
		state: ipnstate.Status{
			BackendState:   ipn.Running.String(),
			Self:           self,
			CurrentTailnet: &ipnstate.TailnetStatus{StableID: "net"},
			Peer:           map[key.NodePublic]*ipnstate.PeerStatus{key.NewNode().Public(): peer},
		},
		dial: func(ctx context.Context, _ netip.AddrPort, _ routeIdentity) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "tcp", upstream.Listener.Addr().String())
		},
	}
	fakeSession(t, dir, control, f)
	discover := func() string {
		t.Helper()
		raw, err := Discover()
		var found []discovered
		if err != nil || json.Unmarshal([]byte(raw), &found) != nil || len(found) != 1 || found[0].Environment != "env" {
			t.Fatalf("discover: %s, %v", raw, err)
		}
		return found[0].Route
	}
	open := func(id string) string {
		t.Helper()
		origin, err := OpenRoute(id)
		if err != nil {
			t.Fatal(err)
		}
		return origin
	}
	reject := func(id string) {
		t.Helper()
		if _, err := OpenRoute(id); err == nil {
			t.Fatal("reused route after peer identity or eligibility changed")
		}
	}
	request := func(origin string, want int) {
		t.Helper()
		res, err := http.Get(origin + "/api/ping")
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		body, err := io.ReadAll(res.Body)
		if err != nil || res.StatusCode != want || want == http.StatusOK && string(body) != "ok" {
			t.Fatalf("proxy returned %d %q, %v", res.StatusCode, body, err)
		}
	}
	// An existing tagged pin must remain usable with its original serialized identity and ID.
	legacy := []byte(`{"Control":"https://control.example","Tailnet":"net","Self":"phone","Peer":"host","Environment":"env"}`)
	sum := sha256.Sum256(legacy)
	tagged := strings.ToLower(base32.StdEncoding.WithPadding(base32.NoPadding).EncodeToString(sum[:]))
	if err := os.WriteFile(filepath.Join(dir, "routes", tagged), legacy, 0600); err != nil {
		t.Fatal(err)
	}
	teamOrigin := open(tagged)
	request(teamOrigin, http.StatusOK)
	self.UserID = 0
	open(tagged)
	self.UserID = 100
	if discover() != tagged {
		t.Fatal("tagged route ID changed across upgrade")
	}

	peer.Tags = nil
	peer.UserID = 100
	reject(tagged)
	Resume(true)
	request(teamOrigin, http.StatusBadGateway)
	personal := discover()
	if personal == tagged {
		t.Fatal("personal and tagged routes share an ID")
	}
	request(open(personal), http.StatusOK)
	if err := Stop(); err != nil {
		t.Fatal(err)
	}
	fakeSession(t, dir, control, f)
	reject(tagged)
	origin := open(personal)
	request(origin, http.StatusOK)
	peer.Expired = true
	reject(personal)
	peer.Expired = false
	peer.ShareeNode = true
	reject(personal)
	peer.ShareeNode = false
	peer.UserID = 200
	reject(personal)
	Resume(true)
	request(origin, http.StatusBadGateway)
	self.UserID = 200
	reject(personal)
	if discover() == personal {
		t.Fatal("new account inherited personal route ID")
	}
	self.UserID, peer.UserID = 100, 0
	reject(personal)
	self.UserID, peer.UserID = 0, 100
	reject(personal)
	self.UserID = 100
	other := views.SliceOf([]string{"tag:other"})
	peer.Tags = &other
	reject(personal)
	reject(tagged)
	peer.Tags = team
	reject(personal)
	peer.UserID = 200
	reject(personal)
	peer.UserID = 100
	if discover() != tagged {
		t.Fatal("expected original tagged route")
	}
	peer.Tags = nil
	if discover() != personal {
		t.Fatal("expected original personal route")
	}
	open(personal)
}

func TestWhoIsRequiresPinnedIdentity(t *testing.T) {
	addr := netip.MustParseAddr("100.64.0.8")
	r := routeIdentity{Self: "phone", Peer: "host", Tailnet: "net", Owner: 100}
	self := &ipnstate.Status{
		BackendState:   ipn.Running.String(),
		Self:           &ipnstate.PeerStatus{ID: r.Self, UserID: r.Owner},
		CurrentTailnet: &ipnstate.TailnetStatus{StableID: r.Tailnet},
	}
	node := &tailcfg.Node{StableID: r.Peer, User: r.Owner, StableTailnetID: r.Tailnet, Addresses: []netip.Prefix{netip.PrefixFrom(addr, 32)}}
	who := &apitype.WhoIsResponse{Node: node, UserProfile: &tailcfg.UserProfile{ID: r.Owner}}
	check := func(want bool) {
		t.Helper()
		if got := verifyWhoIsPeer(self, who, addr, r); got != want {
			t.Fatalf("peer identity accepted = %v, want %v", got, want)
		}
	}
	check(true)
	node.User = 200
	check(false)
	node.User = 100
	who.UserProfile.ID = 200
	check(false)
	who.UserProfile.ID = 100
	self.Self.UserID = 200
	check(false)
	self.Self.UserID = 100
	self.CurrentTailnet.StableID = "other"
	check(false)
	self.CurrentTailnet.StableID = "net"
	node.Sharer = 300
	check(false)
	node.Sharer = 0
	node.Tags = []string{serviceTag}
	check(false)
	r.Owner = 0
	check(true)
	node.Hostinfo = (&tailcfg.Hostinfo{ShareeNode: true}).View()
	check(false)
	node.Hostinfo = tailcfg.HostinfoView{}
	node.Tags = nil
	check(false)
}
