package main

import (
	"net"
	"testing"

	"tailscale.com/net/netmon"
	"tailscale.com/net/netns"
)

func TestSidecarUsesSystemRoutes(t *testing.T) {
	var d net.Dialer
	// Inspect the underlying socket dialer even when ALL_PROXY wraps it.
	netns.FromDialer(t.Logf, netmon.NewStatic(), &d)
	if d.Control != nil || d.ControlContext != nil {
		t.Fatal("netns installed a socket control hook that can bypass system VPN routes")
	}
}
