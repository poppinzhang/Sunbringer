// Package tailnet connects Sunbringer Mobile to personal and tagged servers using an embedded Tailscale node.
package tailnet

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"golang.org/x/net/idna"
	"tailscale.com/client/local"
	"tailscale.com/envknob"
	"tailscale.com/ipn"
	"tailscale.com/ipn/ipnstate"
	"tailscale.com/logtail"
	"tailscale.com/tsnet"
	"tailscale.com/types/logger"
)

var (
	lifecycle  sync.Mutex
	active     atomic.Pointer[session]
	errStopped = errors.New("tailnet node is stopped")
	errPeer    = errors.New("Sunbringer peer is unavailable")
)

type backend interface {
	Status(context.Context) (*ipnstate.Status, error)
	StatusWithoutPeers(context.Context) (*ipnstate.Status, error)
	StartLoginInteractive(context.Context) error
	dialPeer(context.Context, netip.AddrPort, routeIdentity) (net.Conn, error)
	Close() error
}

type embeddedNode struct {
	*local.Client
	server *tsnet.Server
}

func (n *embeddedNode) Close() error { return n.server.Close() }

type session struct {
	node         backend
	control, dir string
	ctx          context.Context
	cancel       context.CancelFunc
	mu           sync.Mutex
	work         sync.WaitGroup
	loginPending bool
	loginAfter   time.Time
}

func newSession(b backend, control, dir string) *session {
	ctx, cancel := context.WithCancel(context.Background())
	return &session{node: b, control: control, dir: dir, ctx: ctx, cancel: cancel}
}

func (s *session) acquire() bool {
	if s == nil {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.ctx.Err() != nil {
		return false
	}
	s.work.Add(1)
	return true
}

func normalizeControl(raw string) (string, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return ipn.DefaultControlURL, nil
	}
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "https" || u.Hostname() == "" || u.User != nil || (u.Path != "" && u.Path != "/") || u.RawPath != "" || strings.ContainsAny(raw, "?#\\") {
		return "", errors.New("control server must be an HTTPS origin")
	}
	host := strings.ToLower(strings.TrimSuffix(u.Hostname(), "."))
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

// Start starts the embedded node, or switches to the identity for the given control server.
func Start(stateDir, controlURL string) error {
	control, err := normalizeControl(controlURL)
	if err != nil {
		return err
	}
	if !filepath.IsAbs(stateDir) {
		return errors.New("tailnet state directory must be absolute")
	}
	hash := sha256.Sum256([]byte(control))
	dir := filepath.Join(stateDir, hex.EncodeToString(hash[:]))
	lifecycle.Lock()
	defer lifecycle.Unlock()
	if s := active.Load(); s != nil && s.dir == dir {
		return nil
	}
	if err := os.MkdirAll(filepath.Join(dir, "routes"), 0700); err != nil {
		return err
	}
	if err := stop(); err != nil {
		return err
	}
	logtail.Disable()
	envknob.SetNoLogsNoSupport()
	server := &tsnet.Server{Dir: dir, Hostname: "sunbringer-mobile", ControlURL: control, UserLogf: logger.Discard}
	client, err := server.LocalClient() // Starts the local backend without waiting for login.
	if err != nil {
		return err
	}
	s := newSession(&embeddedNode{client, server}, control, dir)
	// tsnet initiates login during startup; allow that request to publish its URL.
	s.loginAfter = time.Now().Add(5 * time.Second)
	active.Store(s)
	return nil
}

// Stop cancels pending operations and closes the node while preserving its persistent identity.
func Stop() error {
	lifecycle.Lock()
	defer lifecycle.Unlock()
	return stop()
}

func stop() error {
	s := active.Swap(nil)
	if s == nil {
		return nil
	}
	s.mu.Lock()
	s.cancel()
	s.mu.Unlock()
	listeners.Lock()
	for _, route := range listeners.byID {
		route.retire()
	}
	listeners.Unlock()
	s.work.Wait()
	return s.node.Close()
}

type statusResult struct {
	State    string `json:"state"`
	LoginURL string `json:"loginUrl,omitempty"`
}

// Status returns the current state and the HTTPS browser URL when the node needs login.
func Status() (string, error) {
	s := active.Load()
	if !s.acquire() {
		return `{"state":"stopped"}`, nil
	}
	defer s.work.Done()
	ctx, cancel := context.WithTimeout(s.ctx, 5*time.Second)
	defer cancel()
	st, err := s.node.StatusWithoutPeers(ctx)
	if err != nil {
		return "", err
	}
	result := statusResult{State: "starting"}
	switch st.BackendState {
	case ipn.Running.String():
		result.State = "running"
		s.mu.Lock()
		s.loginPending = false
		s.mu.Unlock()
	case ipn.Stopped.String():
		result.State = "stopped"
	case ipn.NeedsMachineAuth.String():
		result.State = "needsApproval"
	case ipn.NeedsLogin.String():
		result.State = "needsLogin"
		if st.AuthURL != "" {
			u, err := url.Parse(st.AuthURL)
			if err != nil || u.Scheme != "https" || u.Hostname() == "" || u.User != nil {
				return "", errors.New("control server returned an invalid login URL")
			}
			result.LoginURL = st.AuthURL
			// The URL clears when registration succeeds, before the first netmap
			// saves the node key. A second interactive login would rotate that key.
			s.mu.Lock()
			s.loginPending = true
			s.mu.Unlock()
		} else {
			s.mu.Lock()
			request := !s.loginPending && !time.Now().Before(s.loginAfter)
			if request {
				s.loginPending = true
			}
			s.mu.Unlock()
			if request {
				if err := s.node.StartLoginInteractive(ctx); err != nil {
					s.mu.Lock()
					s.loginPending = false
					s.mu.Unlock()
					return "", err
				}
			}
		}
	}
	data, err := json.Marshal(result)
	return string(data), err
}
