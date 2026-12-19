package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"net"
	"net/netip"
	"net/url"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"

	"golang.org/x/net/idna"
	"tailscale.com/client/local"
	"tailscale.com/envknob"
	"tailscale.com/ipn"
	"tailscale.com/ipn/ipnstate"
	"tailscale.com/ipn/store"
	"tailscale.com/logtail"
	"tailscale.com/tsnet"
	"tailscale.com/types/logger"
)

const (
	serviceTag   = "tag:sunbringer"
	servicePort  = 3773
	loginGrace   = 5 * time.Second // Give tsnet time to publish its own login URL first.
	loginTimeout = 30 * time.Second
)

// Status is the normalized node state reported to the parent process.
type Status struct {
	State        string   `json:"state"`
	ControlURL   string   `json:"controlUrl"`
	Hostname     string   `json:"hostname,omitempty"`
	LoginURL     string   `json:"loginUrl,omitempty"`
	MagicDNSName string   `json:"magicDnsName,omitempty"`
	TailscaleIPs []string `json:"tailscaleIps"`
	Tags         []string `json:"tags"`
	Tagged       bool     `json:"tagged"`
	TailnetName  string   `json:"tailnetName,omitempty"`
	Port         int      `json:"port"`
	Error        string   `json:"error,omitempty"`
}

func (s Status) equal(o Status) bool {
	return s.State == o.State && s.ControlURL == o.ControlURL && s.Hostname == o.Hostname &&
		s.LoginURL == o.LoginURL && s.MagicDNSName == o.MagicDNSName && s.Tagged == o.Tagged &&
		s.TailnetName == o.TailnetName && s.Port == o.Port && s.Error == o.Error &&
		slices.Equal(s.TailscaleIPs, o.TailscaleIPs) && slices.Equal(s.Tags, o.Tags)
}

func stoppedStatus() Status {
	return Status{State: "stopped", TailscaleIPs: []string{}, Tags: []string{}, Port: servicePort}
}

type backend interface {
	Listen(network, addr string) (net.Listener, error)
	StatusWithoutPeers(context.Context) (*ipnstate.Status, error)
	StartLoginInteractive(context.Context) error
	// watch blocks until ctx ends or the bus fails, calling changed for each IPN notification.
	watch(ctx context.Context, changed func(errMsg string)) error
	Close() error
}

type openFunc func(cfg config, authKey string, forceLogin bool) (backend, error)

type embeddedNode struct {
	*local.Client
	server *tsnet.Server
}

func (n *embeddedNode) Listen(network, addr string) (net.Listener, error) {
	return n.server.Listen(network, addr)
}

func (n *embeddedNode) Close() error { return n.server.Close() }

func (n *embeddedNode) watch(ctx context.Context, changed func(errMsg string)) error {
	w, err := n.WatchIPNBus(ctx, ipn.NotifyInitialState)
	if err != nil {
		return err
	}
	defer w.Close()
	for {
		note, err := w.Next()
		if err != nil {
			return err
		}
		errMsg := ""
		if note.ErrMessage != nil {
			errMsg = strings.TrimSpace(*note.ErrMessage)
		}
		changed(errMsg)
	}
}

func enrolledPrefs(state ipn.StateStore) *ipn.Prefs {
	profile, err := state.ReadState(ipn.CurrentProfileStateKey)
	if err != nil || len(profile) == 0 {
		return nil
	}
	raw, err := state.ReadState(ipn.StateKey(profile))
	var prefs ipn.Prefs
	if err != nil || ipn.PrefsFromBytes(raw, &prefs) != nil || prefs.LoggedOut ||
		prefs.Persist == nil || prefs.Persist.NodeID == "" {
		return nil
	}
	return &prefs
}

func newEmbeddedServer(cfg config, authKey string, forceLogin bool) (*tsnet.Server, bool, error) {
	state, err := store.New(logger.Discard, filepath.Join(cfg.dir, "tailscaled.state"))
	if err != nil {
		return nil, false, err
	}
	server := &tsnet.Server{
		Dir:        cfg.dir,
		Store:      state,
		Hostname:   cfg.hostname,
		ControlURL: cfg.control,
		AuthKey:    authKey,
		UserLogf:   logger.Discard,
	}
	// Dropping a legacy registration's tag can expire its key, even if a replacement
	// key fails. Only OAuth client secrets require a tag for new registrations.
	previous := enrolledPrefs(state)
	if strings.HasPrefix(authKey, "tskey-client-") || (previous != nil && slices.Contains(previous.AdvertiseTags, serviceTag)) {
		server.AdvertiseTags = []string{serviceTag}
	}
	// tsnet already starts login on new nodes. A second login can reuse a one-time key.
	reenroll := previous != nil && forceLogin && authKey != ""
	return server, reenroll, nil
}

func openEmbedded(cfg config, authKey string, forceLogin bool) (backend, error) {
	logtail.Disable()
	envknob.SetNoLogsNoSupport()
	server, reenroll, err := newEmbeddedServer(cfg, authKey, forceLogin)
	if err != nil {
		return nil, err
	}
	client, err := server.LocalClient() // Starts the backend without waiting for login.
	if err == nil && reenroll {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		st, stErr := client.StatusWithoutPeers(ctx)
		if stErr == nil && st.BackendState != ipn.NeedsLogin.String() {
			err = client.StartLoginInteractive(ctx)
		}
		cancel()
	}
	if err != nil {
		server.Close()
		return nil, err
	}
	return &embeddedNode{client, server}, nil
}

type config struct {
	dir, control, hostname, target string
}

func newConfig(stateDir, controlURL, hostname, targetURL string) (config, error) {
	if !filepath.IsAbs(stateDir) {
		return config{}, errors.New("tailnet state directory must be absolute")
	}
	control, err := normalizeControl(controlURL)
	if err != nil {
		return config{}, err
	}
	target, err := validateTargetURL(targetURL)
	if err != nil {
		return config{}, err
	}
	// Each control server keeps its own node identity.
	hash := sha256.Sum256([]byte(control))
	return config{
		dir:      filepath.Join(filepath.Clean(stateDir), hex.EncodeToString(hash[:])),
		control:  control,
		hostname: sanitizeHostname(hostname),
		target:   target,
	}, nil
}

func normalizeControl(raw string) (string, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return ipn.DefaultControlURL, nil
	}
	if strings.ContainsFunc(raw, func(r rune) bool { return r <= 0x20 || r == 0x7f }) {
		return "", errors.New("control server must be an HTTPS origin")
	}
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "https" || u.Hostname() == "" || u.User != nil || (u.Path != "" && u.Path != "/") || u.RawPath != "" || strings.ContainsAny(raw, "?#\\") {
		return "", errors.New("control server must be an HTTPS origin")
	}
	host := strings.ToLower(strings.TrimSuffix(u.Hostname(), "."))
	if host == "" || strings.HasPrefix(host, ".") || strings.HasSuffix(host, ".") || strings.Contains(host, "..") {
		return "", errors.New("invalid control host")
	}
	if ip, err := netip.ParseAddr(host); err == nil {
		if ip.Zone() != "" {
			return "", errors.New("invalid control host")
		}
		host = ip.String()
	} else {
		host, err = idna.Lookup.ToASCII(host)
		if err != nil || host == "" || strings.ContainsAny(host, ":[]%") {
			return "", errors.New("invalid control host")
		}
	}
	port := u.Port()
	if port != "" {
		n, err := strconv.ParseUint(port, 10, 16)
		if err != nil || n == 0 {
			return "", errors.New("invalid control port")
		}
		if n != 443 {
			host = net.JoinHostPort(host, strconv.FormatUint(n, 10))
		} else {
			port = ""
		}
	}
	if port == "" && strings.Contains(host, ":") {
		host = "[" + host + "]"
	}
	control := "https://" + host
	if ipn.IsLoginServerSynonym(control) {
		return ipn.DefaultControlURL, nil
	}
	return control, nil
}

func publicControl(control string) string {
	if control == ipn.DefaultControlURL {
		return ""
	}
	return control
}

func sanitizeHostname(raw string) string {
	var b strings.Builder
	for _, r := range strings.ToLower(raw) {
		if r >= 'a' && r <= 'z' || r >= '0' && r <= '9' {
			b.WriteRune(r)
		} else if b.Len() > 0 && !strings.HasSuffix(b.String(), "-") {
			b.WriteByte('-')
		}
	}
	name := b.String()
	if len(name) > 63 {
		name = name[:63]
	}
	if name = strings.Trim(name, "-"); name == "" {
		return "sunbringer"
	}
	return name
}

func validLoginURL(raw string) bool {
	// A link the settings page cannot open must not end the wait for a usable URL.
	if strings.Contains(raw, "\\") || strings.ContainsFunc(raw, unicode.IsSpace) {
		return false
	}
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "https" || strings.TrimRight(u.Hostname(), ".") == "" || u.User != nil {
		return false
	}
	if port := u.Port(); port != "" {
		n, err := strconv.ParseUint(port, 10, 16)
		return err == nil && n != 0
	}
	return true
}

func snapshot(cfg config, st *ipnstate.Status) Status {
	out := Status{
		State: "starting", ControlURL: publicControl(cfg.control), Hostname: cfg.hostname,
		TailscaleIPs: []string{}, Tags: []string{}, Port: servicePort,
	}
	switch st.BackendState {
	case ipn.Running.String():
		out.State = "running"
	case ipn.Stopped.String():
		out.State = "stopped"
	case ipn.NeedsMachineAuth.String():
		out.State = "needsApproval"
	case ipn.NeedsLogin.String():
		out.State = "needsLogin"
		if validLoginURL(st.AuthURL) {
			out.LoginURL = st.AuthURL
		}
	}
	for _, ip := range st.TailscaleIPs {
		out.TailscaleIPs = append(out.TailscaleIPs, ip.String())
	}
	if st.Self != nil {
		out.MagicDNSName = strings.TrimSuffix(st.Self.DNSName, ".")
		if st.Self.Tags != nil {
			out.Tags = st.Self.Tags.AppendTo(out.Tags)
		}
	}
	out.Tagged = slices.Contains(out.Tags, serviceTag)
	if st.CurrentTailnet != nil {
		out.TailnetName = st.CurrentTailnet.Name
	}
	return out
}

type session struct {
	cfg      config
	authKey  string
	node     backend
	listener net.Listener
	proxy    *tailnetProxy
	publish  func(Status)
	ctx      context.Context
	cancel   context.CancelFunc
	work     sync.WaitGroup

	mu             sync.Mutex
	last           Status
	lastErr        string
	loginRequested bool
	loginURLIssued bool
	loginAfter     time.Time
	loginDeadline  time.Time
	loginTimer     *time.Timer
}

func startSession(cfg config, authKey string, forceLogin bool, open openFunc, publish func(Status)) (*session, error) {
	node, err := open(cfg, authKey, forceLogin)
	if err != nil {
		return nil, err
	}
	listener, err := node.Listen("tcp", ":"+strconv.Itoa(servicePort))
	if err != nil {
		node.Close()
		return nil, err
	}
	ctx, cancel := context.WithCancel(context.Background())
	s := &session{
		cfg: cfg, authKey: authKey, node: node, listener: listener, proxy: newTailnetProxy(cfg.target), publish: publish,
		ctx: ctx, cancel: cancel,
	}
	s.last = snapshot(cfg, &ipnstate.Status{})
	s.work.Go(func() { _ = s.proxy.serve(listener) })
	s.startWatch()
	return s, nil
}

func (s *session) startWatch() {
	s.loginAfter = time.Now().Add(loginGrace)
	s.loginTimer = time.NewTimer(loginGrace)
	s.work.Go(s.watch)
}

func (s *session) recordError(errMsg string) {
	if s.authKey != "" {
		errMsg = strings.ReplaceAll(errMsg, s.authKey, "[redacted]")
	}
	s.mu.Lock()
	s.lastErr = errMsg
	s.mu.Unlock()
}

func (s *session) hasError() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.lastErr != "" || s.last.Error != ""
}

func (s *session) watch() {
	changed := make(chan struct{}, 1)
	s.work.Go(func() {
		for s.ctx.Err() == nil {
			_ = s.node.watch(s.ctx, func(errMsg string) {
				if errMsg != "" {
					s.recordError(errMsg)
				}
				select {
				case changed <- struct{}{}:
				default:
				}
			})
			select {
			case <-s.ctx.Done():
			case <-time.After(time.Second):
			}
		}
	})
	defer s.loginTimer.Stop()
	for {
		select {
		case <-s.ctx.Done():
			return
		case <-changed:
		case <-s.loginTimer.C:
		}
		s.refresh()
	}
}

// refresh reads the backend, requests a login URL when one is missing, and publishes changes.
func (s *session) refresh() Status {
	s.mu.Lock()
	defer s.mu.Unlock()
	ctx, cancel := context.WithTimeout(s.ctx, 5*time.Second)
	defer cancel()
	st, err := s.node.StatusWithoutPeers(ctx)
	// A failed status read must not consume the only timer that can end a pending wait.
	next := s.last
	if err == nil {
		next = snapshot(s.cfg, st)
	} else if s.loginDeadline.IsZero() || s.ctx.Err() != nil {
		return s.last
	}
	if next.State == "running" {
		s.loginRequested, s.loginURLIssued, s.lastErr = false, false, ""
	}
	if next.LoginURL != "" {
		// The URL clears when registration succeeds, before the first netmap
		// saves the node key. A second interactive login would rotate that key.
		s.loginURLIssued = true
	}
	next.Error = s.lastErr
	switch {
	case next.State != "needsLogin" || s.loginURLIssued || next.Error != "":
		s.loginDeadline = time.Time{}
	case s.last.Error != "":
		next.Error = s.last.Error
	case err == nil && st.AuthURL != "":
		next.Error = "The control server returned an invalid sign-in link."
	default:
		next.Error = s.waitForLogin(ctx, err == nil)
	}
	s.last = next
	s.publish(next)
	return next
}

func (s *session) waitForLogin(ctx context.Context, statusAvailable bool) string {
	now := time.Now()
	if s.loginDeadline.IsZero() {
		s.loginDeadline = now.Add(loginTimeout)
	}
	if !now.Before(s.loginDeadline) {
		return "Tailscale sign-in timed out. Check network access to the control server and retry."
	}
	if now.Before(s.loginAfter) {
		return ""
	}
	// An unreachable control server may send no further IPN notifications.
	s.loginTimer.Reset(time.Until(s.loginDeadline))
	if statusAvailable && s.authKey == "" && !s.loginRequested {
		s.loginRequested = true
		if s.node.StartLoginInteractive(ctx) != nil {
			return "Could not request a sign-in link. Try again."
		}
	}
	return ""
}

// close stops serving and shuts the node down, keeping its persisted identity.
func (s *session) close() {
	s.cancel()
	s.proxy.close()
	s.work.Wait()
	_ = s.node.Close()
}
