package tailnet

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/base32"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/netip"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	"golang.org/x/sync/errgroup"
	"tailscale.com/atomicfile"
	"tailscale.com/ipn"
	"tailscale.com/ipn/ipnstate"
	"tailscale.com/net/tsaddr"
	"tailscale.com/tailcfg"
	"tailscale.com/types/views"
)

const (
	serviceTag     = "tag:sunbringer"
	servicePort    = 3773
	descriptorPath = "/.well-known/t3/environment"
	probeTimeout   = 5 * time.Second
)

var routeIDPattern = regexp.MustCompile(`^[a-z2-7]{52}$`)

type routeIdentity struct {
	Control     string
	Tailnet     tailcfg.StableTailnetID
	Self, Peer  tailcfg.StableNodeID
	Environment string
}

func (r routeIdentity) id() string {
	data, _ := json.Marshal(r)
	h := sha256.Sum256(data)
	return strings.ToLower(base32.StdEncoding.WithPadding(base32.NoPadding).EncodeToString(h[:]))
}

func (s *session) snapshot(ctx context.Context) (*ipnstate.Status, routeIdentity, error) {
	st, err := s.node.Status(ctx)
	if err != nil {
		return nil, routeIdentity{}, err
	}
	if st.BackendState != ipn.Running.String() || st.Self == nil || st.Self.ID == "" {
		return nil, routeIdentity{}, errors.New("tailnet node is not running")
	}
	r := routeIdentity{Control: s.control, Self: st.Self.ID}
	if st.CurrentTailnet != nil {
		r.Tailnet = st.CurrentTailnet.StableID
	}
	return st, r, nil
}

func eligible(p *ipnstate.PeerStatus) bool {
	return p != nil && p.ID != "" && p.InNetworkMap && !p.ShareeNode && p.AltSharerUserID == 0 && !p.Expired && p.Tags != nil && views.SliceContains(*p.Tags, serviceTag)
}

type discovered struct {
	Label       string `json:"label"`
	Environment string `json:"environmentId"`
	Route       string `json:"routeId"`
}

// Discover returns tagged peers that served a valid Sunbringer descriptor through the tailnet.
func Discover() (string, error) {
	s := active.Load()
	if !s.acquire() {
		return "", errStopped
	}
	defer s.work.Done()
	st, base, err := s.snapshot(s.ctx)
	if err != nil {
		return "", err
	}
	group, ctx := errgroup.WithContext(s.ctx)
	group.SetLimit(8)
	results := []discovered{}
	var mu sync.Mutex
	for _, p := range st.Peer {
		if !eligible(p) || p.ID == base.Self {
			continue
		}
		if ctx.Err() != nil {
			break
		}
		group.Go(func() error {
			r := base
			r.Peer = p.ID
			conn, desc, err := s.probe(ctx, r, p, false)
			if err != nil {
				return nil
			}
			conn.Close()
			r.Environment = desc.Environment
			id := r.id()
			path := filepath.Join(s.dir, "routes", id)
			data, _ := json.Marshal(r)
			// Each pin is immutable. Concurrent discoveries may persist the same pin.
			if existing, _ := os.ReadFile(path); string(existing) != string(data) {
				if err := atomicfile.WriteFile(path, data, 0600); err != nil {
					return err
				}
			}
			mu.Lock()
			results = append(results, discovered{desc.Label, desc.Environment, id})
			mu.Unlock()
			return nil
		})
	}
	if err := group.Wait(); err != nil {
		return "", err
	}
	if err := s.ctx.Err(); err != nil {
		return "", err
	}
	sort.Slice(results, func(i, j int) bool {
		if results[i].Label == results[j].Label {
			return results[i].Route < results[j].Route
		}
		return results[i].Label < results[j].Label
	})
	data, err := json.Marshal(results)
	return string(data), err
}

func (s *session) readPin(id string) (routeIdentity, error) {
	var r routeIdentity
	if !routeIDPattern.MatchString(id) {
		return r, errors.New("invalid tailnet route ID")
	}
	data, err := os.ReadFile(filepath.Join(s.dir, "routes", id))
	if err != nil {
		return r, errors.New("unknown tailnet route")
	}
	if json.Unmarshal(data, &r) != nil || r.Control != s.control || r.Environment == "" || r.id() != id {
		return r, errors.New("invalid tailnet route metadata")
	}
	return r, nil
}

func (s *session) connect(ctx context.Context, r routeIdentity, reuse bool) (net.Conn, error) {
	st, current, err := s.snapshot(ctx)
	if err != nil {
		return nil, err
	}
	if current.Self != r.Self || (r.Tailnet != "" && current.Tailnet != r.Tailnet) {
		return nil, errPeer
	}
	// Older controllers did not publish a tailnet ID. The control server and
	// both stable node IDs still pin those routes when a controller is upgraded.
	r.Tailnet = current.Tailnet
	for _, p := range st.Peer {
		if eligible(p) && p.ID == r.Peer {
			c, _, err := s.probe(ctx, r, p, reuse)
			return c, err
		}
	}
	return nil, errPeer
}

func (n *embeddedNode) dialPeer(ctx context.Context, dst netip.AddrPort, r routeIdentity) (net.Conn, error) {
	// Server.Dial can use the system dialer if the peer disappears. This callback
	// is the TCP implementation used by tsnet itself for userspace peers.
	dial := n.server.Sys().Dialer.Get().NetstackDialTCP
	if dial == nil {
		return nil, errPeer
	}
	conn, err := dial(ctx, dst)
	if err != nil {
		return nil, err
	}
	owner, err := n.WhoIs(ctx, dst.Addr().String())
	if err != nil || owner == nil || owner.Node == nil {
		conn.Close()
		return nil, errPeer
	}
	node := owner.Node
	if node.StableID != r.Peer || node.Expired || !slices.Contains(node.Tags, serviceTag) ||
		(node.StableTailnetID != "" && r.Tailnet != "" && node.StableTailnetID != r.Tailnet) ||
		!slices.Contains(node.Addresses, netip.PrefixFrom(dst.Addr(), dst.Addr().BitLen())) {
		conn.Close()
		return nil, errPeer
	}
	return conn, nil
}

type descriptor struct {
	Environment  string                     `json:"environmentId"`
	Label        string                     `json:"label"`
	Version      string                     `json:"serverVersion"`
	Platform     struct{ OS, Arch string }  `json:"platform"`
	Capabilities map[string]json.RawMessage `json:"capabilities"`
}

func (s *session) probe(ctx context.Context, r routeIdentity, peer *ipnstate.PeerStatus, reuse bool) (net.Conn, descriptor, error) {
	for _, ip := range peer.TailscaleIPs {
		if !tsaddr.IsTailscaleIP(ip) || ip.Is4In6() || tsaddr.TailscaleViaRange().Contains(ip) || ip == tsaddr.TailscaleServiceIP() || ip == tsaddr.TailscaleServiceIPv6() {
			continue
		}
		dst := netip.AddrPortFrom(ip, servicePort)
		ctx, cancel := context.WithTimeout(ctx, probeTimeout)
		c, err := s.node.dialPeer(ctx, dst, r)
		if err != nil {
			cancel()
			continue
		}
		closeOnCancel := context.AfterFunc(ctx, func() { c.Close() })
		deadline, _ := ctx.Deadline()
		_ = c.SetDeadline(deadline)
		desc, err := readDescriptor(c, dst, reuse)
		ready := closeOnCancel()
		cancel()
		if err != nil || !ready || (r.Environment != "" && r.Environment != desc.Environment) {
			c.Close()
			return nil, descriptor{}, errors.New("peer did not confirm the Sunbringer environment")
		}
		if err := c.SetDeadline(time.Time{}); err != nil {
			c.Close()
			return nil, descriptor{}, err
		}
		return c, desc, nil
	}
	return nil, descriptor{}, errPeer
}

// Verify the descriptor on the very TCP connection that will carry credentials.
// The HTTP transport can then keep that verified connection alive for ordinary requests.
func readDescriptor(c net.Conn, dst netip.AddrPort, reuse bool) (descriptor, error) {
	var d descriptor
	req, err := http.NewRequest(http.MethodGet, "http://"+dst.String()+descriptorPath, nil)
	if err != nil {
		return d, err
	}
	req.Header.Set("Accept", "application/json")
	if err := req.Write(c); err != nil {
		return d, err
	}
	br := bufio.NewReader(io.LimitReader(c, 128<<10))
	resp, err := http.ReadResponse(br, req)
	if err != nil {
		return d, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK || (reuse && resp.Close) {
		return d, errPeer
	}
	const maxBody = 64 << 10
	data, err := io.ReadAll(io.LimitReader(resp.Body, maxBody+1))
	if err != nil || len(data) > maxBody || br.Buffered() != 0 || json.Unmarshal(data, &d) != nil ||
		strings.TrimSpace(d.Environment) == "" || d.Environment != strings.TrimSpace(d.Environment) ||
		strings.TrimSpace(d.Label) == "" || strings.TrimSpace(d.Version) == "" || d.Capabilities == nil ||
		!slices.Contains([]string{"darwin", "linux", "windows", "unknown"}, d.Platform.OS) ||
		!slices.Contains([]string{"arm64", "x64", "other"}, d.Platform.Arch) {
		return d, errPeer
	}
	return d, nil
}
