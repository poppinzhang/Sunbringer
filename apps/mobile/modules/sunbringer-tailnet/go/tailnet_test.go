package tailnet

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/coder/websocket"
	"tailscale.com/ipn"
	"tailscale.com/ipn/ipnstate"
	"tailscale.com/tailcfg"
	"tailscale.com/types/key"
	"tailscale.com/types/views"
)

type fakeNode struct {
	state  ipnstate.Status
	dial   func(context.Context, netip.AddrPort, routeIdentity) (net.Conn, error)
	logins atomic.Int32
}

func (f *fakeNode) Status(context.Context) (*ipnstate.Status, error) { return &f.state, nil }
func (f *fakeNode) StatusWithoutPeers(ctx context.Context) (*ipnstate.Status, error) {
	return f.Status(ctx)
}
func (f *fakeNode) StartLoginInteractive(context.Context) error { f.logins.Add(1); return nil }
func (f *fakeNode) Close() error                                { return nil }
func (f *fakeNode) dialPeer(ctx context.Context, dst netip.AddrPort, r routeIdentity) (net.Conn, error) {
	return f.dial(ctx, dst, r)
}

func fakeSession(t *testing.T, dir, control string, f *fakeNode) {
	t.Helper()
	if err := os.MkdirAll(filepath.Join(dir, "routes"), 0700); err != nil {
		t.Fatal(err)
	}
	s := newSession(f, control, dir)
	if !active.CompareAndSwap(nil, s) {
		t.Fatal("node already active")
	}
	t.Cleanup(func() {
		if active.Load() == s {
			if err := Stop(); err != nil {
				t.Error(err)
			}
		}
	})
}

func TestRegistrationFinishesBeforeStartingAnotherLogin(t *testing.T) {
	f := &fakeNode{state: ipnstate.Status{BackendState: ipn.NeedsLogin.String(), AuthURL: "https://headscale.example/register/test"}}
	fakeSession(t, t.TempDir(), ipn.DefaultControlURL, f)
	for _, state := range []string{ipn.NeedsLogin.String(), ipn.NeedsLogin.String(), ipn.Running.String()} {
		f.state.BackendState = state
		if _, err := Status(); err != nil {
			t.Fatal(err)
		}
		f.state.AuthURL = ""
	}
	if f.logins.Load() != 0 {
		t.Fatal("registration was interrupted while awaiting the first netmap")
	}
	f.state.BackendState = ipn.NeedsLogin.String()
	if _, err := Status(); err != nil || f.logins.Load() != 1 {
		t.Fatalf("subsequent login: %d requests, %v", f.logins.Load(), err)
	}
}

func taggedPeer(id tailcfg.StableNodeID, ip string) *ipnstate.PeerStatus {
	tags := views.SliceOf([]string{serviceTag})
	return &ipnstate.PeerStatus{ID: id, Tags: &tags, InNetworkMap: true, TailscaleIPs: []netip.Addr{netip.MustParseAddr(ip)}}
}

func TestLoginAndControl(t *testing.T) {
	for input, want := range map[string]string{
		"": ipn.DefaultControlURL, "https://Login.tailScale.COM:443/": ipn.DefaultControlURL,
		"HTTPS://HeadScale.Example.:08443/": "https://headscale.example:8443",
		"https://[2001:db8::1]:443/":        "https://[2001:db8::1]",
	} {
		if got, err := normalizeControl(input); err != nil || want != got {
			t.Errorf("%q: %q, %v", input, got, err)
		}
	}
	for _, bad := range []string{"http://controller", "https://user@controller", "https://control/path", "https://control?x", "https://control#x", "https://control:99999"} {
		if _, err := normalizeControl(bad); err == nil {
			t.Errorf("accepted %q", bad)
		}
	}
	f := &fakeNode{state: ipnstate.Status{BackendState: ipn.NeedsLogin.String()}}
	fakeSession(t, t.TempDir(), ipn.DefaultControlURL, f)
	var calls sync.WaitGroup
	for range 12 {
		calls.Go(func() {
			got, err := Status()
			if err != nil || got != `{"state":"needsLogin"}` {
				t.Errorf("status %s, %v", got, err)
			}
		})
	}
	calls.Wait()
	if got := f.logins.Load(); got != 1 {
		t.Fatalf("%d login attempts", got)
	}
	f.state.AuthURL = "https://headscale.example/register/abc"
	got, err := Status()
	if err != nil || !strings.Contains(got, f.state.AuthURL) {
		t.Fatalf("%s, %v", got, err)
	}
	f.state.AuthURL = "file:///local"
	if _, err := Status(); err == nil {
		t.Error("unsafe browser URL accepted")
	}
	f.state.BackendState = ipn.NeedsMachineAuth.String()
	if got, err := Status(); got != `{"state":"needsApproval"}` || err != nil {
		t.Fatalf("awaiting device approval: %s, %v", got, err)
	}
	if err := Stop(); err != nil {
		t.Fatal(err)
	}
	if got, _ := Status(); got != `{"state":"stopped"}` {
		t.Error(got)
	}
}

func TestPinnedRoute(t *testing.T) {
	var environment atomic.Value
	environment.Store("env-a")
	var probeRedirect atomic.Bool
	var seen atomic.Int32
	var socketEnded = make(chan struct{})
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		if req.URL.Path == descriptorPath {
			if req.Header.Get("Authorization") != "" {
				t.Error("credential on descriptor probe")
			}
			if probeRedirect.Load() {
				http.Redirect(w, req, "http://example.invalid/", 307)
				return
			}
			fmt.Fprintf(w, `{"environmentId":%q,"label":"Studio","serverVersion":"1","platform":{"os":"linux","arch":"x64"},"capabilities":{}}`, environment.Load())
			return
		}
		if req.URL.Path == "/ws" {
			if req.URL.Query().Get("dpop") != "signed" || !strings.HasPrefix(req.Host, "127.0.0.1:") {
				t.Error("wrong upgrade host or proof")
			}
			conn, err := websocket.Accept(w, req, nil)
			if err != nil {
				t.Error(err)
				return
			}
			defer close(socketEnded)
			defer conn.CloseNow()
			ty, msg, err := conn.Read(req.Context())
			if err != nil {
				t.Error(err)
				return
			}
			if err := conn.Write(req.Context(), ty, msg); err != nil {
				t.Error(err)
				return
			}
			_, _, _ = conn.Read(req.Context())
			return
		}
		switch req.URL.Path {
		case "/redirect":
			http.Redirect(w, req, "/api/file?ok=1", http.StatusTemporaryRedirect)
		case "/leave":
			http.Redirect(w, req, "http://example.invalid/private", http.StatusPermanentRedirect)
		case "/api/file":
			seen.Add(1)
			if req.Header.Get("Authorization") != "DPoP token" || req.Header.Get("Dpop") != "signed" {
				t.Error("lost credentials")
			}
			for k := range req.Header {
				if strings.HasPrefix(strings.ToLower(k), "x-forwarded-") || k == "Forwarded" || k == "X-Real-Ip" {
					t.Errorf("forwarded %s", k)
				}
			}
			fmt.Fprint(w, req.Host+req.URL.RequestURI())
		default:
			t.Errorf("unexpected path %s", req.URL.Path)
		}
	}))
	defer upstream.Close()
	selected := taggedPeer("peer-a", "100.64.0.8")
	allowed := views.SliceOf([]netip.Prefix{netip.MustParsePrefix("192.168.0.0/16")})
	selected.AllowedIPs = &allowed
	untagged := taggedPeer("untagged", "100.64.0.9")
	untagged.Tags = nil
	absent := taggedPeer("absent", "100.64.0.10")
	absent.InNetworkMap = false
	bogus := taggedPeer("bogus", "192.168.0.12")
	f := &fakeNode{state: ipnstate.Status{BackendState: ipn.Running.String(), Self: &ipnstate.PeerStatus{ID: "phone"},
		CurrentTailnet: &ipnstate.TailnetStatus{StableID: "tailnet-1"},
		Peer:           make(map[key.NodePublic]*ipnstate.PeerStatus)}}
	for _, p := range []*ipnstate.PeerStatus{selected, untagged, absent, bogus} {
		f.state.Peer[key.NewNode().Public()] = p
	}
	f.dial = func(ctx context.Context, dst netip.AddrPort, r routeIdentity) (net.Conn, error) {
		if dst.String() != "100.64.0.8:3773" || r.Peer != "peer-a" {
			t.Errorf("unexpected dial %v %q", dst, r.Peer)
			return nil, errPeer
		}
		return (&net.Dialer{}).DialContext(ctx, "tcp", upstream.Listener.Addr().String())
	}
	dir := t.TempDir()
	control := "https://headscale.example"
	fakeSession(t, dir, control, f)
	discover := func() discovered {
		t.Helper()
		result, err := Discover()
		if err != nil {
			t.Fatal(err)
		}
		var peers []discovered
		if json.Unmarshal([]byte(result), &peers) != nil || len(peers) != 1 || peers[0].Label != "Studio" || peers[0].Environment != "env-a" || !routeIDPattern.MatchString(peers[0].Route) {
			t.Fatalf("peers: %s", result)
		}
		return peers[0]
	}
	probeRedirect.Store(true)
	if got, err := Discover(); err != nil || got != "[]" {
		t.Fatalf("followed probe redirect: %s, %v", got, err)
	}
	probeRedirect.Store(false)
	entry := discover()
	open := func() string {
		t.Helper()
		origin, err := OpenRoute(entry.Route)
		if err != nil {
			t.Fatal(err)
		}
		return origin
	}
	origin := open()
	if got := open(); got != origin {
		t.Fatalf("second open: %s", got)
	}
	client := &http.Client{CheckRedirect: func(r *http.Request, via []*http.Request) error { return http.ErrUseLastResponse }}
	request := func(path, host string) (int, string, http.Header) {
		t.Helper()
		req, err := http.NewRequest("POST", origin+path, strings.NewReader("payload"))
		if err != nil {
			t.Fatal(err)
		}
		if host != "" {
			req.Host = host
		}
		req.Header.Set("Authorization", "DPoP token")
		req.Header.Set("DPoP", "signed")
		for _, h := range []string{"Forwarded", "X-Forwarded-Host", "X-Forwarded-Proto", "X-Forwarded-Weird", "X-Real-IP"} {
			req.Header.Set(h, "forged")
		}
		resp, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		body, err := io.ReadAll(resp.Body)
		if err != nil {
			t.Fatal(err)
		}
		return resp.StatusCode, string(body), resp.Header
	}
	if code, body, _ := request("/api/file?sig=a%2Fb", ""); code != 200 || body != strings.TrimPrefix(origin, "http://")+"/api/file?sig=a%2Fb" {
		t.Fatalf("proxy: %d %q", code, body)
	}
	if code, _, _ := request("/api/file", "evil.invalid"); code != 400 {
		t.Fatal(code)
	}
	if code, _, header := request("/redirect", ""); code != 307 || header.Get("Location") != origin+"/api/file?ok=1" {
		t.Fatalf("%d %v", code, header)
	}
	if code, _, header := request("/leave", ""); code != 502 || header.Get("Location") != "" {
		t.Fatalf("%d %v", code, header)
	}
	// Force the accept loop to exit as if iOS reclaimed its socket. Another
	// owner of the old address must never satisfy an open or a local health check.
	old := listeners.byID[entry.Route]
	serving := old.binding.Load().ctx
	old.listener.Close()
	<-serving.Done()
	occupied, err := net.Listen("tcp4", old.host)
	if err != nil {
		t.Fatal(err)
	}
	defer occupied.Close()
	if ListenerActive(origin) {
		t.Fatal("lost address is still usable")
	}
	origin = open()
	if origin == "http://"+old.host || !ListenerActive(origin) {
		t.Fatalf("recovered origin %s", origin)
	}
	occupied.Close()
	listeners.Lock()
	otherListener, err := reserveListener("another-pin", old.listener.Addr().(*net.TCPAddr))
	listeners.Unlock()
	if err != nil {
		t.Fatal(err)
	}
	otherListener.listener.Close()
	if otherListener.host == old.host {
		t.Fatal("reassigned a reclaimed origin to another pin")
	}
	wsURL := "ws" + strings.TrimPrefix(origin, "http") + "/ws?dpop=signed"
	ws, _, err := websocket.Dial(t.Context(), wsURL, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer ws.CloseNow()
	if err = ws.Write(t.Context(), websocket.MessageText, []byte("hello")); err != nil {
		t.Fatal(err)
	}
	if _, msg, err := ws.Read(t.Context()); err != nil || string(msg) != "hello" {
		t.Fatalf("echo: %s %v", msg, err)
	}
	environment.Store("env-b")
	if _, err := OpenRoute(entry.Route); err == nil {
		t.Fatal("accepted replacement environment")
	}
	if err = Stop(); err != nil {
		t.Fatal(err)
	}
	<-socketEnded
	if code, _, _ := request("/api/file", ""); code != 410 {
		t.Fatalf("retired route: %d", code)
	}
	environment.Store("env-a")
	fakeSession(t, dir, control, f)
	if got := discover(); got != entry {
		t.Fatalf("unstable route: %+v", got)
	}
	for range 3 {
		if next := open(); next != origin {
			t.Fatal("reopening the same identity allocated a listener")
		}
		if err := Stop(); err != nil {
			t.Fatal(err)
		}
		if code, _, _ := request("/api/file", ""); code != 410 {
			t.Fatal("disabled route forwarded")
		}
		fakeSession(t, dir, control, f)
	}
	if _, _, err := ws.Read(t.Context()); err == nil {
		t.Fatal("retired websocket survived restart")
	}
	other := "https://control-b.example"
	if err := Stop(); err != nil {
		t.Fatal(err)
	}
	fakeSession(t, t.TempDir(), other, f)
	second := discover()
	if second.Route == entry.Route {
		t.Fatal("cross-control route ID collision")
	}
	secondOrigin, err := OpenRoute(second.Route)
	if err != nil || secondOrigin == origin {
		t.Fatalf("cross-control listener: %s %v", secondOrigin, err)
	}
	if code, _, _ := request("/api/file", ""); code != 410 {
		t.Fatal("old URL forwarded to a different control plane")
	}
	if _, err := OpenRoute(entry.Route); err == nil {
		t.Fatal("opened a pin under another control plane")
	}
	if err := Stop(); err != nil {
		t.Fatal(err)
	}
	fakeSession(t, dir, control, f)
	f.state.CurrentTailnet.StableID = "other"
	if _, err := OpenRoute(entry.Route); err == nil {
		t.Fatal("opened another tailnet")
	}
	f.state.CurrentTailnet.StableID = ""
	if _, err := OpenRoute(entry.Route); err == nil {
		t.Fatal("ignored a previously known tailnet ID")
	}
	legacy := discover()
	f.state.CurrentTailnet.StableID = "tailnet-1"
	if _, err := OpenRoute(legacy.Route); err != nil {
		t.Fatalf("controller upgrade invalidated a saved route: %v", err)
	}
	selected.Tags = nil
	if _, err := OpenRoute(entry.Route); err == nil {
		t.Fatal("opened untagged peer")
	}
	for _, bad := range []string{"../routes/" + entry.Route, strings.ToUpper(entry.Route)} {
		if _, err := OpenRoute(bad); err == nil {
			t.Fatalf("opened invalid route %q", bad)
		}
	}
	if seen.Load() != 1 {
		t.Errorf("unexpected authenticated requests: %d", seen.Load())
	}
}

func TestStopCancelsDiscovery(t *testing.T) {
	p := taggedPeer("peer", "100.64.0.1")
	f := &fakeNode{state: ipnstate.Status{BackendState: "Running", Self: &ipnstate.PeerStatus{ID: "self"}, Peer: map[key.NodePublic]*ipnstate.PeerStatus{key.NewNode().Public(): p}}}
	started := make(chan struct{})
	f.dial = func(ctx context.Context, _ netip.AddrPort, _ routeIdentity) (net.Conn, error) {
		close(started)
		<-ctx.Done()
		return nil, ctx.Err()
	}
	fakeSession(t, t.TempDir(), ipn.DefaultControlURL, f)
	done := make(chan error)
	go func() { _, err := Discover(); done <- err }()
	<-started
	if err := Stop(); err != nil {
		t.Fatal(err)
	}
	if err := <-done; !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
}

func TestRedirectsStayInsideRoute(t *testing.T) {
	base, _ := url.Parse("http://127.0.0.1:12345/api/pair")
	for _, loc := range []string{"//external.invalid/x", "http://localhost:12345", "/\\external.invalid", "javascript:alert(1)", "https:opaque", " http://other.invalid "} {
		resp := &http.Response{Header: http.Header{"Location": {loc}}, Request: &http.Request{URL: base}}
		if err := restrictRedirect(resp, base.Host); err == nil {
			t.Errorf("accepted %q as %s", loc, resp.Header.Get("Location"))
		}
	}
	for _, loc := range []string{"next", "/?q=1", "///external.invalid/x"} {
		resp := &http.Response{Header: http.Header{"Location": {loc}}, Request: &http.Request{URL: base}}
		if err := restrictRedirect(resp, base.Host); err != nil {
			t.Errorf("%s: %v", loc, err)
		}
		u, _ := url.Parse(resp.Header.Get("Location"))
		if !slices.Equal([]string{u.Scheme, u.Host}, []string{"http", base.Host}) {
			t.Errorf("redirect escaped: %v", u)
		}
	}
}
