package main

import (
	"errors"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"time"
)

// validateTargetURL accepts only a loopback HTTP origin and returns its canonical host:port.
func validateTargetURL(raw string) (string, error) {
	invalid := errors.New("target must be a loopback HTTP origin")
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "http" || u.User != nil || u.Opaque != "" || (u.Path != "" && u.Path != "/") || u.RawPath != "" || strings.ContainsAny(raw, "?#\\") {
		return "", invalid
	}
	ip, err := netip.ParseAddr(u.Hostname())
	if err != nil || (ip != netip.MustParseAddr("127.0.0.1") && ip != netip.IPv6Loopback()) {
		return "", invalid
	}
	port, err := strconv.ParseUint(u.Port(), 10, 16)
	if err != nil || port == 0 {
		return "", invalid
	}
	return net.JoinHostPort(ip.String(), strconv.FormatUint(port, 10)), nil
}

type tailnetProxy struct {
	server    *http.Server
	transport *http.Transport
}

func newTailnetProxy(target string) *tailnetProxy {
	transport := &http.Transport{
		DialContext:  (&net.Dialer{Timeout: 10 * time.Second}).DialContext,
		MaxIdleConns: 32, MaxIdleConnsPerHost: 32, IdleConnTimeout: 60 * time.Second, DisableCompression: true,
	}
	proxy := &httputil.ReverseProxy{
		Transport:     transport,
		FlushInterval: -1,
		Rewrite: func(pr *httputil.ProxyRequest) {
			pr.Out.URL.Scheme, pr.Out.URL.Host = "http", target
			// Clients sign DPoP proofs for the Host they sent, and the server verifies that header.
			pr.Out.Host = pr.In.Host
			// Tailnet peers must not choose the forwarding headers the server trusts from loopback.
			for key := range pr.Out.Header {
				name := strings.ToLower(key)
				if strings.HasPrefix(name, "x-forwarded-") || name == "x-real-ip" || name == "forwarded" {
					pr.Out.Header.Del(key)
				}
			}
			if host, _, err := net.SplitHostPort(pr.In.RemoteAddr); err == nil {
				if ip, err := netip.ParseAddr(host); err == nil {
					pr.Out.Header.Set("X-Forwarded-For", ip.Unmap().WithZone("").String())
				}
			}
		},
		ErrorLog: log.New(io.Discard, "", 0),
		ErrorHandler: func(w http.ResponseWriter, _ *http.Request, _ error) {
			http.Error(w, "Sunbringer server unavailable", http.StatusBadGateway)
		},
	}
	handler := http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		if req.Method == http.MethodConnect || req.URL.IsAbs() || !strings.HasPrefix(req.RequestURI, "/") {
			http.Error(w, "invalid request", http.StatusBadRequest)
			return
		}
		proxy.ServeHTTP(w, req)
	})
	return &tailnetProxy{
		server: &http.Server{
			Handler: handler, ReadHeaderTimeout: 10 * time.Second, IdleTimeout: time.Minute,
			MaxHeaderBytes: 64 << 10, ErrorLog: log.New(io.Discard, "", 0),
		},
		transport: transport,
	}
}

func (p *tailnetProxy) serve(l net.Listener) error { return p.server.Serve(l) }

func (p *tailnetProxy) close() {
	p.server.Close()
	p.transport.CloseIdleConnections()
}
