package tailnet

import (
	"context"
	"errors"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// Native transfers may retry an issued origin. Its pin outlives the listening
// socket, including when iOS reclaims the socket during suspension.
var listeners = struct {
	sync.Mutex
	byID  map[string]*loopbackRoute
	owner map[string]string
}{byID: make(map[string]*loopbackRoute), owner: make(map[string]string)}

type loopbackRoute struct {
	host     string
	listener *net.TCPListener
	binding  atomic.Pointer[proxyBinding]
}

type proxyBinding struct {
	presentation presentationTickets
	session      *session
	ctx          context.Context
	cancel       context.CancelFunc
	transport    *http.Transport
	proxy        *httputil.ReverseProxy
}

func (p *loopbackRoute) retire() {
	if b := p.binding.Swap(nil); b != nil {
		b.cancel()
		b.transport.CloseIdleConnections()
	}
}

// OpenRoute revalidates a saved route and returns its loopback HTTP origin for this node session.
func OpenRoute(routeID string) (string, error) {
	s := active.Load()
	if !s.acquire() {
		return "", errStopped
	}
	defer s.work.Done()
	r, err := s.readPin(routeID)
	if err != nil {
		return "", err
	}
	c, err := s.connect(s.ctx, r, false)
	if err != nil {
		return "", err
	}
	c.Close()
	listeners.Lock()
	defer listeners.Unlock()
	if s.ctx.Err() != nil {
		return "", errStopped
	}
	p := listeners.byID[routeID]
	if p == nil || !p.listening() {
		var preferred *net.TCPAddr
		if p != nil {
			p.retire()
			p.listener.Close()
			preferred = p.listener.Addr().(*net.TCPAddr)
		}
		p, err = reserveListener(routeID, preferred)
		if err != nil {
			return "", err
		}
		listeners.byID[routeID] = p
	}
	if p.binding.Load() == nil {
		p.bind(s, r)
	}
	return "http://" + p.host, nil
}

func (p *loopbackRoute) bind(s *session, r routeIdentity) {
	bindingCtx, cancelBinding := context.WithCancel(s.ctx)
	transport := &http.Transport{
		MaxIdleConns: 4, IdleConnTimeout: 60 * time.Second, DisableCompression: true,
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			if !s.acquire() {
				return nil, errStopped
			}
			defer s.work.Done()
			// net/http can detach dials from the request context when pooling connections.
			ctx, cancel := context.WithCancel(ctx)
			stop := context.AfterFunc(bindingCtx, cancel)
			defer stop()
			defer cancel()
			return s.connect(ctx, r, true)
		},
	}
	proxy := &httputil.ReverseProxy{
		Transport: transport,
		Rewrite: func(pr *httputil.ProxyRequest) {
			pr.Out.URL.Scheme, pr.Out.URL.Host, pr.Out.Host = "http", p.host, p.host
			// ReverseProxy removes the standard forwarding headers. Remove aliases and
			// every X-Forwarded-* extension as well; the backend derives DPoP from Host.
			for key := range pr.Out.Header {
				name := strings.ToLower(key)
				if strings.HasPrefix(name, "x-forwarded-") || name == "x-real-ip" || name == "forwarded" {
					pr.Out.Header.Del(key)
				}
			}
		},
		ModifyResponse: func(resp *http.Response) error { return restrictRedirect(resp, p.host) },
		ErrorLog:       log.New(io.Discard, "", 0),
		ErrorHandler: func(w http.ResponseWriter, _ *http.Request, _ error) {
			http.Error(w, "Sunbringer peer unavailable", http.StatusBadGateway)
		},
	}
	p.binding.Store(&proxyBinding{session: s, ctx: bindingCtx, cancel: cancelBinding, transport: transport, proxy: proxy})
}

// Darwin also checks the kernel socket while its Go accept loop may still be asleep.
var listeningFD = func(uintptr) bool { return true }

func (p *loopbackRoute) listening() bool {
	raw, err := p.listener.SyscallConn()
	if err != nil {
		return false
	}
	healthy := false
	err = raw.Control(func(fd uintptr) { healthy = listeningFD(fd) })
	return err == nil && healthy
}

// ListenerActive checks our own descriptor and handler before a client uses an issued origin.
func ListenerActive(origin string) bool {
	listeners.Lock()
	defer listeners.Unlock()
	return activeBindingLocked(origin) != nil
}

func activeBindingLocked(origin string) *proxyBinding {
	host, ok := strings.CutPrefix(origin, "http://")
	if !ok {
		return nil
	}
	p := listeners.byID[listeners.owner[host]]
	if p == nil || p.host != host {
		return nil
	}
	b := p.binding.Load()
	if b == nil || b.ctx.Err() != nil || !p.listening() {
		return nil
	}
	return b
}

// Resume refreshes the running node in place, including a pending browser enrollment.
func Resume(longBackground bool) {
	s := active.Load()
	if !s.acquire() {
		return
	}
	defer s.work.Done()
	if n, ok := s.node.(*embeddedNode); ok {
		sys := n.server.Sys()
		sys.NetMon.Get().InjectEvent()
		if longBackground {
			sock := sys.MagicSock.Get()
			sock.Rebind()
			sock.ReSTUN("mobile-resume")
		}
	}
	listeners.Lock()
	defer listeners.Unlock()
	for _, p := range listeners.byID {
		if b := p.binding.Load(); b != nil && b.session == s {
			if !p.listening() {
				p.retire()
				p.listener.Close()
			} else if longBackground {
				b.transport.CloseIdleConnections()
			}
		}
	}
}

func reserveListener(routeID string, preferred *net.TCPAddr) (*loopbackRoute, error) {
	var listener *net.TCPListener
	for listener == nil {
		addr := preferred
		preferred = nil
		if addr == nil {
			addr = &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1)}
		}
		candidate, err := net.ListenTCP("tcp4", addr)
		if err != nil {
			if addr.Port != 0 {
				continue
			}
			return nil, err
		}
		if owner := listeners.owner[candidate.Addr().String()]; owner != "" && owner != routeID {
			// Hold rejected ports until the allocator picks another one.
			defer candidate.Close()
			continue
		}
		listener = candidate
	}
	p := &loopbackRoute{host: listener.Addr().String(), listener: listener}
	listeners.owner[p.host] = routeID
	httpd := &http.Server{
		Handler: p, ReadHeaderTimeout: 10 * time.Second, IdleTimeout: time.Minute, MaxHeaderBytes: 64 << 10,
		ConnContext: func(ctx context.Context, c net.Conn) context.Context {
			return context.WithValue(ctx, clientConnKey{}, c)
		},
		ErrorLog: log.New(io.Discard, "", 0),
	}
	go func() {
		_ = httpd.Serve(listener)
		listeners.Lock()
		p.retire()
		listeners.Unlock()
	}()
	return p, nil
}

type clientConnKey struct{}

func (p *loopbackRoute) ServeHTTP(w http.ResponseWriter, req *http.Request) {
	if req.Host != p.host || req.URL.IsAbs() || !strings.HasPrefix(req.RequestURI, "/") || req.Method == http.MethodConnect {
		http.Error(w, "invalid loopback route request", http.StatusBadRequest)
		return
	}
	if origin := req.Header.Get("Origin"); origin != "" && origin != "http://"+p.host {
		http.Error(w, "invalid loopback route origin", http.StatusForbidden)
		return
	}
	if upgrade := req.Header.Get("Upgrade"); upgrade != "" && !strings.EqualFold(upgrade, "websocket") {
		http.Error(w, "unsupported protocol upgrade", http.StatusBadRequest)
		return
	}
	b := p.binding.Load()
	if b == nil || !b.session.acquire() {
		http.Error(w, "tailnet route is closed", http.StatusGone)
		return
	}
	defer b.session.work.Done()
	ctx, cancel := context.WithCancel(req.Context())
	defer cancel()
	stop := context.AfterFunc(b.ctx, func() {
		cancel()
		// Server.Close doesn't close hijacked WebSockets. Closing the client also
		// unblocks streams stalled on a request body or a downstream write.
		if c, ok := ctx.Value(clientConnKey{}).(net.Conn); ok {
			c.Close()
		}
	})
	defer stop()
	b.serveHTTP(w, req.WithContext(ctx))
}

func restrictRedirect(resp *http.Response, host string) error {
	resp.Header.Del("Alt-Svc")
	resp.Header.Del("Refresh")
	presentation := resp.Request.Context().Value(presentationRequestKey{}) != nil
	if presentation {
		resp.Header.Del("Link")
		resp.Header.Del("Content-Location")
	}
	locations := resp.Header.Values("Location")
	if len(locations) == 0 {
		return nil
	}
	if presentation {
		// A same-origin redirect could put the upstream ticket back in the player's URL.
		return errors.New("presentation redirect refused")
	}
	if len(locations) != 1 || strings.ContainsAny(locations[0], "\\\t\r\n") {
		return errors.New("invalid redirect")
	}
	base := *resp.Request.URL
	base.Scheme, base.Host = "http", host
	target, err := url.Parse(strings.TrimSpace(locations[0]))
	if err != nil {
		return err
	}
	target = base.ResolveReference(target)
	if target.Scheme != "http" || target.Host != host || target.User != nil || target.Opaque != "" {
		return errors.New("redirect leaves the tailnet route")
	}
	resp.Header.Set("Location", target.String())
	return nil
}
