package main

import (
	"bufio"
	"context"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
)

func TestValidateTargetURL(t *testing.T) {
	for input, want := range map[string]string{
		"http://127.0.0.1:3774":  "127.0.0.1:3774",
		"http://127.0.0.1:3774/": "127.0.0.1:3774",
		"http://[::1]:08080":     "[::1]:8080",
	} {
		if got, err := validateTargetURL(input); err != nil || got != want {
			t.Errorf("%q: %q, %v", input, got, err)
		}
	}
	for _, bad := range []string{
		"", "https://127.0.0.1:3774", "http://localhost:3774", "http://127.0.0.2:3774", "http://192.168.1.2:3774",
		"http://[::ffff:127.0.0.1]:3774", "http://[fe80::1%25lo0]:3774", "http://127.0.0.1", "http://127.0.0.1:0",
		"http://127.0.0.1:65536", "http://user@127.0.0.1:3774", "http://127.0.0.1:3774/api", "http://127.0.0.1:3774?x",
		"http://127.0.0.1:3774#x", `http://127.0.0.1:3774\`, "ws://127.0.0.1:3774",
	} {
		if got, err := validateTargetURL(bad); err == nil {
			t.Errorf("accepted %q as %q", bad, got)
		}
	}
}

// serveProxy runs the tailnet proxy on a loopback listener standing in for tailnet port 3773.
func serveProxy(t *testing.T, backend *httptest.Server) string {
	t.Helper()
	target, err := validateTargetURL(backend.URL)
	if err != nil {
		t.Fatal(err)
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	p := newTailnetProxy(target)
	go p.serve(ln)
	t.Cleanup(p.close)
	return ln.Addr().String()
}

func TestProxyKeepsConnectionHostAndPeerAddress(t *testing.T) {
	seen := make(chan http.Header, 2)
	hosts := make(chan string, 2)
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seen <- r.Header.Clone()
		hosts <- r.Host
		w.Header().Set("Content-Type", "application/json")
		io.WriteString(w, `{"environmentId":"env"}`)
	}))
	defer backend.Close()
	addr := serveProxy(t, backend)

	conn, err := net.Dial("tcp", addr)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	conn.SetDeadline(time.Now().Add(10 * time.Second))
	reader := bufio.NewReader(conn)
	for _, path := range []string{"/.well-known/t3/environment", "/api/auth/session"} {
		req, _ := http.NewRequest(http.MethodGet, "http://127.0.0.1:54321"+path, nil)
		req.Header.Set("X-Forwarded-Proto", "https")
		req.Header.Set("X-Forwarded-For", "1.2.3.4")
		req.Header.Set("X-Forwarded-Host", "evil.example")
		req.Header.Set("X-Real-IP", "1.2.3.4")
		req.Header.Set("Forwarded", "for=1.2.3.4;proto=https")
		if err := req.Write(conn); err != nil {
			t.Fatal(err)
		}
		resp, err := http.ReadResponse(reader, req)
		if err != nil {
			t.Fatal(err)
		}
		body, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK || resp.Close || string(body) != `{"environmentId":"env"}` {
			t.Fatalf("%s: %d close=%v %q", path, resp.StatusCode, resp.Close, body)
		}
		header := <-seen
		if host := <-hosts; host != "127.0.0.1:54321" {
			t.Fatalf("%s: backend saw Host %q", path, host)
		}
		if got := header.Values("X-Forwarded-For"); len(got) != 1 || got[0] != "127.0.0.1" {
			t.Fatalf("%s: X-Forwarded-For %q", path, got)
		}
		for _, name := range []string{"X-Forwarded-Proto", "X-Forwarded-Host", "X-Real-Ip", "Forwarded"} {
			if v := header.Get(name); v != "" {
				t.Fatalf("%s: forwarded spoofed %s=%q", path, name, v)
			}
		}
	}
}

func TestProxyRejectsNonOriginRequests(t *testing.T) {
	backend := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		t.Error("request reached the server")
	}))
	defer backend.Close()
	addr := serveProxy(t, backend)
	for _, line := range []string{"CONNECT example.com:443 HTTP/1.1", "GET http://example.com/ HTTP/1.1"} {
		conn, err := net.Dial("tcp", addr)
		if err != nil {
			t.Fatal(err)
		}
		conn.SetDeadline(time.Now().Add(10 * time.Second))
		io.WriteString(conn, line+"\r\nHost: example.com\r\n\r\n")
		resp, err := http.ReadResponse(bufio.NewReader(conn), nil)
		conn.Close()
		if err != nil || resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("%s: %v, %v", line, resp, err)
		}
	}
}

func TestProxyWebSocket(t *testing.T) {
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Host != "127.0.0.1:54321" {
			t.Errorf("upgrade Host %q", r.Host)
		}
		c, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
		if err != nil {
			return
		}
		defer c.CloseNow()
		kind, data, err := c.Read(r.Context())
		if err != nil {
			return
		}
		c.Write(r.Context(), kind, append([]byte("echo:"), data...))
		c.Close(websocket.StatusNormalClosure, "")
	}))
	defer backend.Close()
	addr := serveProxy(t, backend)

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	c, _, err := websocket.Dial(ctx, "ws://"+addr+"/ws", &websocket.DialOptions{
		HTTPClient: &http.Client{Transport: &http.Transport{}}, // No ambient HTTP proxy.
		Host:       "127.0.0.1:54321",
	})
	if err != nil {
		t.Fatal(err)
	}
	defer c.CloseNow()
	if err := c.Write(ctx, websocket.MessageText, []byte("hello")); err != nil {
		t.Fatal(err)
	}
	_, data, err := c.Read(ctx)
	if err != nil || !strings.HasPrefix(string(data), "echo:hello") {
		t.Fatalf("read %q, %v", data, err)
	}
}
