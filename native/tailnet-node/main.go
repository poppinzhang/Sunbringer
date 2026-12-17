// Command sunbringer-tailnet joins a Sunbringer server host to a tailnet as a
// tagged node and forwards tailnet port 3773 to the local Sunbringer server.
// Its parent drives it with newline-delimited JSON on stdin and stdout.
package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"os"
	"os/signal"
	"strings"
	"sync"
	"syscall"

	"tailscale.com/net/netns"
)

const (
	protocolVersion = 1
	maxCommandBytes = 256 << 10
)

// Only explicit start commands may configure the node.
var ambientEnv = []string{
	"TS_AUTHKEY", "TS_AUTH_KEY", "TS_CLIENT_SECRET", "TS_CLIENT_ID", "TS_ID_TOKEN", "TS_AUDIENCE",
	"TS_CONTROL_URL", "TSNET_FORCE_LOGIN",
}

func init() {
	// This userspace-only sidecar installs no host routes that could loop back into tsnet.
	// Binding to the default interface can bypass VPN routes to the control server.
	netns.SetEnabled(false)
}

func main() {
	for _, name := range ambientEnv {
		os.Unsetenv(name)
	}
	// stdout carries the protocol; keep library logs, which can include login URLs, off stderr.
	log.SetOutput(io.Discard)
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	err := newController(os.Stdout, openEmbedded).run(ctx, os.Stdin)
	stop()
	if err != nil {
		os.Exit(1)
	}
}

type command struct {
	ID         string `json:"id"`
	Type       string `json:"type"`
	StateDir   string `json:"stateDir"`
	ControlURL string `json:"controlUrl"`
	Hostname   string `json:"hostname"`
	TargetURL  string `json:"targetUrl"`
	AuthKey    string `json:"authKey"`
	ForceLogin bool   `json:"forceLogin,omitempty"`
}

type response struct {
	Type   string  `json:"type"`
	ID     string  `json:"id"`
	OK     bool    `json:"ok"`
	Status *Status `json:"status,omitempty"`
	Error  string  `json:"error,omitempty"`
}

type controller struct {
	open    openFunc
	session *session // Owned by the command loop.

	outMu sync.Mutex
	out   *json.Encoder
	last  Status
}

func newController(out io.Writer, open openFunc) *controller {
	enc := json.NewEncoder(out)
	enc.SetEscapeHTML(false)
	return &controller{open: open, out: enc, last: stoppedStatus()}
}

func (c *controller) write(v any) {
	c.outMu.Lock()
	defer c.outMu.Unlock()
	_ = c.out.Encode(v)
}

func (c *controller) publish(st Status) {
	c.outMu.Lock()
	defer c.outMu.Unlock()
	if st.equal(c.last) {
		return
	}
	c.last = st
	_ = c.out.Encode(struct {
		Type   string `json:"type"`
		Status Status `json:"status"`
	}{"status", st})
}

// run serves commands until stdin closes or ctx ends, then stops the node.
func (c *controller) run(ctx context.Context, in io.Reader) error {
	c.write(struct {
		Type            string `json:"type"`
		ProtocolVersion int    `json:"protocolVersion"`
	}{"hello", protocolVersion})
	defer c.stopSession()
	lines := make(chan []byte)
	done := make(chan error, 1)
	go func() {
		scanner := bufio.NewScanner(in)
		scanner.Buffer(make([]byte, 0, 64<<10), maxCommandBytes)
		for scanner.Scan() {
			select {
			case lines <- bytes.Clone(scanner.Bytes()):
			case <-ctx.Done():
				return
			}
		}
		done <- scanner.Err()
	}()
	for {
		select {
		case <-ctx.Done():
			return nil
		case err := <-done:
			return err
		case line := <-lines:
			c.handle(line)
		}
	}
}

func (c *controller) handle(line []byte) {
	if len(bytes.TrimSpace(line)) == 0 {
		return
	}
	var cmd command
	if err := json.Unmarshal(line, &cmd); err != nil {
		c.write(response{Type: "response", ID: cmd.ID, Error: "invalid command"})
		return
	}
	var st Status
	var err error
	switch cmd.Type {
	case "start":
		st, err = c.start(cmd)
	case "status":
		st = stoppedStatus()
		if c.session != nil {
			st = c.session.refresh()
		}
	case "stop":
		c.stopSession()
		st = stoppedStatus()
	default:
		err = errors.New("unknown command")
	}
	if err != nil {
		message := err.Error()
		if cmd.AuthKey != "" {
			message = strings.ReplaceAll(message, cmd.AuthKey, "[redacted]")
		}
		c.write(response{Type: "response", ID: cmd.ID, Error: message})
		return
	}
	c.write(response{Type: "response", ID: cmd.ID, OK: true, Status: &st})
}

func (c *controller) start(cmd command) (Status, error) {
	cfg, err := newConfig(cmd.StateDir, cmd.ControlURL, cmd.Hostname, cmd.TargetURL)
	if err != nil {
		return Status{}, err
	}
	if c.session != nil && c.session.cfg == cfg && !cmd.ForceLogin && !c.session.hasError() && (cmd.AuthKey == "" || cmd.AuthKey == c.session.authKey) {
		return c.session.refresh(), nil
	}
	c.stopSession()
	// The directory holds the node's private key.
	if err := os.MkdirAll(cfg.dir, 0700); err != nil {
		return Status{}, err
	}
	if err := os.Chmod(cfg.dir, 0700); err != nil {
		return Status{}, err
	}
	s, err := startSession(cfg, cmd.AuthKey, cmd.ForceLogin, c.open, c.publish)
	if err != nil {
		return Status{}, err
	}
	c.session = s
	return s.refresh(), nil
}

func (c *controller) stopSession() {
	if c.session == nil {
		return
	}
	c.session.close()
	c.session = nil
	c.publish(stoppedStatus())
}
