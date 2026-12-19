package main

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"tailscale.com/ipn"
	"tailscale.com/ipn/ipnstate"
	"tailscale.com/tailcfg"
	"tailscale.com/types/persist"
	"tailscale.com/types/views"
)

func TestNormalizeControl(t *testing.T) {
	for input, want := range map[string]string{
		"":                                   ipn.DefaultControlURL,
		"https://Login.tailScale.COM:443/":   ipn.DefaultControlURL,
		"HTTPS://HeadScale.Example.:08443/":  "https://headscale.example:8443",
		"https://[2001:db8::1]:443/":         "https://[2001:db8::1]",
		"https://[::ffff:192.0.2.1]/":        "https://[::ffff:192.0.2.1]",
		"https://fußball.example/":           "https://xn--fuball-cta.example",
		"https://xn--fuball-cta.example:443": "https://xn--fuball-cta.example",
	} {
		if got, err := normalizeControl(input); err != nil || got != want {
			t.Errorf("%q: %q, %v", input, got, err)
		}
	}
	for _, bad := range []string{
		"http://controller",
		"https://user@controller",
		"https://control/path",
		"https://control?x",
		"https://control#x",
		"https://control:99999",
		`https://control\x`,
		"https://headscale.example..",
		"https://.headscale.example",
		"https://head..scale.example",
		"https://head\tscale.example",
		"https://head scale.example",
	} {
		if _, err := normalizeControl(bad); err == nil {
			t.Errorf("accepted %q", bad)
		}
	}
	if got := publicControl(ipn.DefaultControlURL); got != "" {
		t.Errorf("default control exposed as %q", got)
	}
}

func TestSanitizeHostname(t *testing.T) {
	for input, want := range map[string]string{
		"":                             "sunbringer",
		"---":                          "sunbringer",
		"My MacBook Pro.local":         "my-macbook-pro-local",
		"  build_box--01  ":            "build-box-01",
		"Ünïcode":                      "n-code",
		strings.Repeat("a", 70):        strings.Repeat("a", 63),
		strings.Repeat("a", 62) + "-b": strings.Repeat("a", 62),
	} {
		if got := sanitizeHostname(input); got != want {
			t.Errorf("%q: got %q, want %q", input, got, want)
		}
	}
}

func TestEmbeddedRegistrationTags(t *testing.T) {
	cfg := config{dir: t.TempDir(), control: "https://control.example", hostname: "build-box"}
	check := func(key string, forceLogin, wantReenroll bool, want ...string) ipn.StateStore {
		t.Helper()
		server, reenroll, err := newEmbeddedServer(cfg, key, forceLogin)
		if err != nil {
			t.Fatal(err)
		}
		if reenroll != wantReenroll {
			t.Errorf("explicit re-enrollment = %t, want %t", reenroll, wantReenroll)
		}
		if !slices.Equal(server.AdvertiseTags, want) {
			t.Errorf("registration requested tags %v, want %v", server.AdvertiseTags, want)
		}
		if server.AuthKey != key || server.Dir != cfg.dir || server.ControlURL != cfg.control {
			t.Error("registration changed the auth key, state directory or control server")
		}
		return server.Store
	}
	state := check("", false, false)
	check("tskey-auth-test", true, false)
	check("tskey-client-test", true, false, serviceTag)

	// Earlier releases asked for the tag even when enrollment never finished.
	const profile = "profile-test"
	if err := state.WriteState(ipn.CurrentProfileStateKey, []byte(profile)); err != nil {
		t.Fatal(err)
	}
	prefs := &ipn.Prefs{AdvertiseTags: []string{serviceTag}}
	if err := state.WriteState(profile, prefs.ToBytes()); err != nil {
		t.Fatal(err)
	}
	check("", false, false)
	prefs.Persist = &persist.Persist{NodeID: "registered"}
	if err := state.WriteState(profile, prefs.ToBytes()); err != nil {
		t.Fatal(err)
	}
	check("", false, false, serviceTag)
	// tsnet applies the preferences before it knows if a replacement key works.
	check("tskey-auth-replace", true, true, serviceTag)
	check("tskey-auth-ambient", false, false, serviceTag)
	prefs.LoggedOut = true
	if err := state.WriteState(profile, prefs.ToBytes()); err != nil {
		t.Fatal(err)
	}
	check("", false, false)
}

type fakeNode struct {
	mu         sync.Mutex
	state      ipnstate.Status
	statusErr  error
	loginErr   error
	notes      chan string
	logins     atomic.Int32
	closed     atomic.Bool
	authKey    string
	forceLogin bool
	cfg        config
	ln         net.Listener
}

func (f *fakeNode) Listen(network, addr string) (net.Listener, error) {
	if network != "tcp" || addr != ":3773" {
		return nil, errors.New("unexpected listener")
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	f.ln = ln
	return ln, err
}

func (f *fakeNode) StatusWithoutPeers(context.Context) (*ipnstate.Status, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.statusErr != nil {
		return nil, f.statusErr
	}
	st := f.state
	return &st, nil
}

func (f *fakeNode) StartLoginInteractive(context.Context) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.logins.Add(1)
	return f.loginErr
}

func (f *fakeNode) Close() error { f.closed.Store(true); return nil }

func (f *fakeNode) watch(ctx context.Context, changed func(errMsg string)) error {
	if f.notes != nil {
		changed("")
	}
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case errMsg := <-f.notes:
			changed(errMsg)
		}
	}
}

func (f *fakeNode) set(update func(*ipnstate.Status)) {
	f.mu.Lock()
	update(&f.state)
	f.mu.Unlock()
	f.notes <- ""
}

func (f *fakeNode) emitError(errMsg string) {
	f.notes <- errMsg
}

type message struct {
	Type            string  `json:"type"`
	ProtocolVersion int     `json:"protocolVersion"`
	ID              string  `json:"id"`
	OK              bool    `json:"ok"`
	Error           string  `json:"error"`
	Status          *Status `json:"status"`
}

type harness struct {
	t      *testing.T
	stdin  *io.PipeWriter
	lines  chan string
	done   chan error
	nodes  chan *fakeNode
	output strings.Builder
}

func newHarness(t *testing.T, initial ipnstate.Status) *harness {
	t.Helper()
	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	h := &harness{t: t, stdin: inW, lines: make(chan string, 64), done: make(chan error, 1), nodes: make(chan *fakeNode, 8)}
	open := func(cfg config, authKey string, forceLogin bool) (backend, error) {
		f := &fakeNode{state: initial, notes: make(chan string), authKey: authKey, forceLogin: forceLogin, cfg: cfg}
		h.nodes <- f
		return f, nil
	}
	go func() {
		scanner := bufio.NewScanner(outR)
		for scanner.Scan() {
			h.lines <- scanner.Text()
		}
		close(h.lines)
	}()
	go func() {
		h.done <- newController(outW, open).run(context.Background(), inR)
		outW.Close()
	}()
	t.Cleanup(func() { inW.Close() })
	if m := h.next(); m.Type != "hello" || m.ProtocolVersion != 1 {
		t.Fatalf("first line %+v", m)
	}
	return h
}

func (h *harness) next() message {
	h.t.Helper()
	select {
	case line, ok := <-h.lines:
		if !ok {
			h.t.Fatal("stdout closed")
		}
		h.output.WriteString(line + "\n")
		var m message
		if err := json.Unmarshal([]byte(line), &m); err != nil {
			h.t.Fatalf("invalid line %q: %v", line, err)
		}
		return m
	case <-time.After(10 * time.Second):
		h.t.Fatal("timed out waiting for output")
	}
	return message{}
}

func (h *harness) send(cmd map[string]any) {
	h.t.Helper()
	data, _ := json.Marshal(cmd)
	if _, err := h.stdin.Write(append(data, '\n')); err != nil {
		h.t.Fatal(err)
	}
}

// request sends a command and returns its response plus the status events before it.
func (h *harness) request(cmd map[string]any) (message, []Status) {
	h.t.Helper()
	h.send(cmd)
	var events []Status
	for {
		m := h.next()
		switch m.Type {
		case "status":
			events = append(events, *m.Status)
		case "response":
			if m.ID != cmd["id"] {
				h.t.Fatalf("response for %q, want %q", m.ID, cmd["id"])
			}
			return m, events
		default:
			h.t.Fatalf("unexpected message %+v", m)
		}
	}
}

func (h *harness) event() Status {
	h.t.Helper()
	m := h.next()
	if m.Type != "status" || m.Status == nil {
		h.t.Fatalf("want status event, got %+v", m)
	}
	return *m.Status
}

func (h *harness) node() *fakeNode {
	h.t.Helper()
	select {
	case f := <-h.nodes:
		return f
	default:
		h.t.Fatal("no node opened")
	}
	return nil
}

func startCommand(id, stateDir string) map[string]any {
	return map[string]any{
		"id": id, "type": "start", "stateDir": stateDir, "controlUrl": "https://HeadScale.Example/",
		"hostname": "Build Box", "targetUrl": "http://127.0.0.1:3774", "authKey": "tskey-auth-secret",
	}
}

func TestControlProtocol(t *testing.T) {
	stateDir := t.TempDir()
	h := newHarness(t, ipnstate.Status{BackendState: ipn.NeedsLogin.String(), AuthURL: "https://headscale.example/register/abc"})

	resp, events := h.request(map[string]any{"id": "1", "type": "status"})
	if !resp.OK || resp.Status.State != "stopped" || resp.Status.Port != servicePort || resp.Status.TailscaleIPs == nil || len(events) != 0 {
		t.Fatalf("initial status %+v, events %v", resp, events)
	}

	resp, events = h.request(startCommand("2", stateDir))
	f := h.node()
	if !resp.OK || resp.Status.State != "needsLogin" || resp.Status.LoginURL != "https://headscale.example/register/abc" ||
		resp.Status.ControlURL != "https://headscale.example" || resp.Status.Hostname != "build-box" {
		t.Fatalf("start %+v", resp)
	}
	if len(events) != 1 || !events[0].equal(*resp.Status) {
		t.Fatalf("start events %+v", events)
	}
	hash := sha256.Sum256([]byte("https://headscale.example"))
	wantDir := filepath.Join(stateDir, hex.EncodeToString(hash[:]))
	if f.cfg.dir != wantDir || f.authKey != "tskey-auth-secret" || f.cfg.target != "127.0.0.1:3774" {
		t.Fatalf("opened with %+v, key %q", f.cfg, f.authKey)
	}
	if info, err := os.Stat(wantDir); err != nil || info.Mode().Perm() != 0700 {
		t.Fatalf("state dir %v, %v", info, err)
	}

	tags := views.SliceOf([]string{"tag:other", serviceTag})
	f.set(func(st *ipnstate.Status) {
		st.BackendState, st.AuthURL = ipn.Running.String(), ""
		st.TailscaleIPs = []netip.Addr{netip.MustParseAddr("100.64.0.7"), netip.MustParseAddr("fd7a:115c:a1e0::7")}
		st.Self = &ipnstate.PeerStatus{DNSName: "build-box.tail.example.", Tags: &tags}
		st.CurrentTailnet = &ipnstate.TailnetStatus{Name: "example.org"}
	})
	running := h.event()
	if running.State != "running" || !running.Tagged || running.MagicDNSName != "build-box.tail.example" ||
		running.TailnetName != "example.org" || strings.Join(running.TailscaleIPs, ",") != "100.64.0.7,fd7a:115c:a1e0::7" || running.LoginURL != "" {
		t.Fatalf("running %+v", running)
	}

	untagged := views.SliceOf([]string{"tag:other"})
	f.set(func(st *ipnstate.Status) { st.Self = &ipnstate.PeerStatus{Tags: &untagged} })
	if st := h.event(); st.Tagged || strings.Join(st.Tags, ",") != "tag:other" {
		t.Fatalf("untagged %+v", st)
	}

	resp, _ = h.request(startCommand("3", stateDir))
	if !resp.OK || len(h.nodes) != 0 {
		t.Fatalf("identical start restarted the node: %+v", resp)
	}

	for _, bad := range []string{
		"http://headscale.example/register", "https://user@headscale.example/register", "javascript:alert(1)",
		"https://.", "https://..", "https://headscale.example:0/register", "https://headscale.example:65536/register",
		"https://headscale.example/register/invalid path",
	} {
		f.set(func(st *ipnstate.Status) { st.BackendState, st.AuthURL = ipn.NeedsLogin.String(), bad })
		resp, _ := h.request(map[string]any{"id": "login", "type": "status"})
		if resp.Status.State != "needsLogin" || resp.Status.LoginURL != "" || resp.Status.Error == "" {
			t.Fatalf("expected an error for %q: %+v", bad, resp.Status)
		}
	}

	restart := startCommand("4", stateDir)
	restart["hostname"] = "other"
	resp, events = h.request(restart)
	next := h.node()
	if !resp.OK || !f.closed.Load() || next.closed.Load() || resp.Status.Hostname != "other" {
		t.Fatalf("reconfigure %+v", resp)
	}
	if len(events) == 0 || events[0].State != "stopped" {
		t.Fatalf("reconfigure events %+v", events)
	}

	resp, events = h.request(map[string]any{"id": "5", "type": "stop"})
	if !resp.OK || resp.Status.State != "stopped" || !next.closed.Load() || len(events) != 1 || events[0].State != "stopped" {
		t.Fatalf("stop %+v, %+v", resp, events)
	}
	if _, err := net.Dial("tcp", next.ln.Addr().String()); err == nil {
		t.Fatal("tailnet listener still open after stop")
	}

	resp, _ = h.request(map[string]any{"id": "6", "type": "bogus"})
	if resp.OK || resp.Error == "" {
		t.Fatalf("unknown command %+v", resp)
	}
	if strings.Contains(h.output.String(), "tskey-auth-secret") {
		t.Fatal("auth key reached stdout")
	}
}

func TestStartValidation(t *testing.T) {
	h := newHarness(t, ipnstate.Status{})
	for name, mutate := range map[string]func(map[string]any){
		"relative state": func(c map[string]any) { c["stateDir"] = "state" },
		"http control":   func(c map[string]any) { c["controlUrl"] = "http://headscale.example" },
		"remote target":  func(c map[string]any) { c["targetUrl"] = "http://192.168.1.2:3773" },
		"https target":   func(c map[string]any) { c["targetUrl"] = "https://127.0.0.1:3773" },
	} {
		cmd := startCommand(name, t.TempDir())
		mutate(cmd)
		resp, _ := h.request(cmd)
		if resp.OK || resp.Error == "" || strings.Contains(resp.Error, "tskey") {
			t.Errorf("%s: %+v", name, resp)
		}
	}
	if len(h.nodes) != 0 {
		t.Fatal("invalid start opened a node")
	}
	h.send(map[string]any{"id": "x"})
	h.stdin.Write([]byte("not json\n"))
	resp := h.next()
	if resp.Type != "response" || resp.OK {
		t.Fatalf("missing type %+v", resp)
	}
	if resp = h.next(); resp.Type != "response" || resp.OK || resp.Error != "invalid command" {
		t.Fatalf("invalid json %+v", resp)
	}
}

func silentLogin(t *testing.T, authKey string, publish func(Status)) (*session, *fakeNode) {
	f := &fakeNode{state: ipnstate.Status{
		BackendState: ipn.NeedsLogin.String(),
		Health:       []string{"failed to reach https://control.example/register/secret"},
	}}
	s := &session{ctx: t.Context(), node: f, authKey: authKey, publish: publish}
	s.startWatch()
	s.refresh()
	return s, f
}

func TestLoginFallbackAfterGrace(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		s, f := silentLogin(t, "", func(Status) {})
		keyed, keyNode := silentLogin(t, "tskey-auth-secret", func(Status) {})
		rejected, rejectedNode := silentLogin(t, "", func(Status) {})
		rejected.recordError("login denied")
		time.Sleep(loginGrace)
		synctest.Wait()
		if st := keyed.refresh(); st.Error != "" || keyNode.logins.Load() != 0 {
			t.Fatalf("interrupted auth key enrollment: %+v, logins=%d", st, keyNode.logins.Load())
		}
		for range 3 {
			if st := s.refresh(); st.State != "needsLogin" || st.Error != "" || f.logins.Load() != 1 {
				t.Fatalf("login after grace: %+v, logins=%d", st, f.logins.Load())
			}
		}
		time.Sleep(time.Minute)
		synctest.Wait()
		if !s.hasError() {
			t.Fatal("refresh prevented login timeout")
		}
		f.state.BackendState = ipn.Running.String()
		if st := s.refresh(); st.Error != "" || s.hasError() {
			t.Fatalf("timeout after login: %+v", st)
		}
		if !keyed.hasError() || keyNode.logins.Load() != 0 {
			t.Fatal("auth key enrollment should time out without requesting an interactive login")
		}
		keyNode.state.BackendState = ipn.Running.String()
		if st := keyed.refresh(); st.Error != "" || keyed.hasError() {
			t.Fatalf("timeout after auth key enrollment: %+v", st)
		}
		if st := rejected.refresh(); st.Error != "login denied" || rejectedNode.logins.Load() != 0 {
			t.Fatalf("overrode backend error: %+v, logins=%d", st, rejectedNode.logins.Load())
		}
	})
}

func TestBrowserLoginWithoutNotifications(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var published atomic.Pointer[Status]
		s, f := silentLogin(t, "", func(st Status) { published.Store(&st) })

		time.Sleep(loginTimeout - time.Second)
		synctest.Wait()
		if st := published.Load(); st.Error != "" || f.logins.Load() != 1 {
			t.Fatalf("before timeout: %+v, logins=%d", st, f.logins.Load())
		}
		time.Sleep(time.Second)
		synctest.Wait()
		if st := published.Load(); st.State != "needsLogin" || st.LoginURL != "" ||
			!strings.Contains(st.Error, "network") || strings.Contains(st.Error, "secret") || !s.hasError() {
			t.Fatalf("missing safe, retryable timeout: %+v", st)
		}
		if st := s.refresh(); st.Error == "" || f.logins.Load() != 1 {
			t.Fatalf("status after timeout: %+v, logins=%d", st, f.logins.Load())
		}

		f.state.AuthURL = "https://control.example/register/late"
		if st := s.refresh(); st.LoginURL != f.state.AuthURL || st.Error != "" || s.hasError() {
			t.Fatalf("late login URL: %+v", st)
		}
		// Registration clears the link before the node reaches Running.
		f.state.AuthURL = ""
		s.refresh()
		time.Sleep(time.Minute)
		synctest.Wait()
		if st := published.Load(); st.Error != "" || f.logins.Load() != 1 {
			t.Fatalf("waiting for approval: %+v, logins=%d", st, f.logins.Load())
		}
	})
}

func TestLoginBackendFailureAllowsRetry(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		failure := errors.New("failed to request https://control.example/register/secret")
		start, first := silentLogin(t, "", func(Status) {})
		read, second := silentLogin(t, "", func(Status) {})
		invalid, third := silentLogin(t, "", func(Status) {})
		third.mu.Lock()
		third.state.AuthURL = "http://control.example/register/secret"
		third.mu.Unlock()
		if st := invalid.refresh(); st.Error == "" || st.LoginURL != "" {
			t.Errorf("invalid link left no retry option: %+v", st)
		}
		first.mu.Lock()
		first.loginErr = failure
		first.mu.Unlock()
		time.Sleep(loginGrace)
		synctest.Wait()
		if !start.hasError() {
			t.Error("failed login request left no retry option")
		}
		second.mu.Lock()
		second.statusErr = failure
		second.mu.Unlock()
		time.Sleep(loginTimeout - loginGrace)
		synctest.Wait()
		if !read.hasError() {
			t.Error("status read failure at the deadline left no retry option")
		}
		for _, s := range []*session{start, read, invalid} {
			if st := s.refresh(); st.Error == "" || strings.Contains(st.Error, "secret") {
				t.Fatalf("expected a safe sign-in error: %+v", st)
			}
		}
	})
}

func TestForceLoginAndAuthKeyErrors(t *testing.T) {
	stateDir := t.TempDir()
	h := newHarness(t, ipnstate.Status{BackendState: ipn.Starting.String()})

	// Ambient start without forceLogin keeps an already-enrolled node without forcing login.
	resp, _ := h.request(startCommand("1", stateDir))
	first := h.node()
	if !resp.OK || first.logins.Load() != 0 {
		t.Fatalf("ambient start triggered login: %+v, logins=%d", resp, first.logins.Load())
	}

	// An explicit key must reach the backend even if the configuration is identical.
	forced := startCommand("2", stateDir)
	forced["forceLogin"] = true
	resp, _ = h.request(forced)
	second := h.node()
	if !resp.OK || !first.closed.Load() || !second.forceLogin || second.authKey != forced["authKey"] {
		t.Fatalf("forceLogin start: ok=%v closed=%v forced=%v", resp.OK, first.closed.Load(), second.forceLogin)
	}

	// Control-plane rejection surfaces on status with the auth key redacted.
	second.set(func(st *ipnstate.Status) { st.BackendState = ipn.NeedsLogin.String() })
	_ = h.event()
	second.emitError("invalid auth key tskey-auth-secret for tag:sunbringer")
	errored := h.event()
	if errored.State != "needsLogin" || errored.Error != "invalid auth key [redacted] for tag:sunbringer" {
		t.Fatalf("unexpected error status %+v", errored)
	}
	if strings.Contains(h.output.String(), "tskey-auth-secret") {
		t.Fatal("auth key leaked in error status")
	}

	// Starting without an authKey after a rejected authKey restarts cleanly for browser login.
	fallback := startCommand("3", stateDir)
	delete(fallback, "authKey")
	resp, _ = h.request(fallback)
	third := h.node()
	if !resp.OK || !second.closed.Load() || third.authKey != "" || resp.Status.Error != "" {
		t.Fatalf("fallback start: resp=%+v closed=%v", resp, second.closed.Load())
	}
}

func TestEOFStopsNode(t *testing.T) {
	h := newHarness(t, ipnstate.Status{BackendState: ipn.Starting.String()})
	h.request(startCommand("1", t.TempDir()))
	f := h.node()
	h.stdin.Close()
	if st := h.event(); st.State != "stopped" {
		t.Fatalf("shutdown event %+v", st)
	}
	select {
	case err := <-h.done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("controller did not exit on EOF")
	}
	if !f.closed.Load() {
		t.Fatal("node not closed on EOF")
	}
}

func TestSnapshotDefaults(t *testing.T) {
	cfg := config{control: ipn.DefaultControlURL, hostname: "sunbringer"}
	tags := views.SliceOf([]string{serviceTag})
	st := snapshot(cfg, &ipnstate.Status{
		BackendState: ipn.NeedsMachineAuth.String(),
		Self:         &ipnstate.PeerStatus{ID: tailcfg.StableNodeID("n1"), Tags: &tags},
	})
	data, _ := json.Marshal(st)
	if string(data) != `{"state":"needsApproval","controlUrl":"","hostname":"sunbringer","tailscaleIps":[],"tags":["tag:sunbringer"],"tagged":true,"port":3773}` {
		t.Fatalf("snapshot %s", data)
	}
	data, _ = json.Marshal(stoppedStatus())
	if string(data) != `{"state":"stopped","controlUrl":"","tailscaleIps":[],"tags":[],"tagged":false,"port":3773}` {
		t.Fatalf("stopped %s", data)
	}
}
