package tailnet

import (
	"encoding/json"
	"errors"
	"net"
	"sync/atomic"

	"tailscale.com/net/netmon"
)

var androidInterfaces atomic.Pointer[[]netmon.Interface]

func init() {
	// Android 11+ denies app UIDs the netlink operations behind net.Interfaces.
	netmon.RegisterInterfaceGetter(func() ([]netmon.Interface, error) {
		if snapshot := androidInterfaces.Load(); snapshot != nil {
			return *snapshot, nil
		}
		return nil, errors.New("Android network information is unavailable")
	})
}

// UpdateAndroidNetwork supplies the initial network and later ConnectivityManager changes.
func UpdateAndroidNetwork(snapshot string) error {
	var state struct {
		Interfaces []struct {
			Name                    string
			Index, MTU              int
			Up, Loopback, Multicast bool
			Addresses               []string
		}
		DefaultInterface, Gateway string
	}
	if err := json.Unmarshal([]byte(snapshot), &state); err != nil {
		return err
	}
	interfaces := make([]netmon.Interface, 0, len(state.Interfaces))
	for _, entry := range state.Interfaces {
		dev := &net.Interface{Name: entry.Name, Index: entry.Index, MTU: entry.MTU}
		if entry.Up {
			dev.Flags |= net.FlagUp | net.FlagRunning
		}
		if entry.Loopback {
			dev.Flags |= net.FlagLoopback
		}
		if entry.Multicast {
			dev.Flags |= net.FlagMulticast
		}
		addrs := make([]net.Addr, 0, len(entry.Addresses))
		for _, addr := range entry.Addresses {
			ip, network, err := net.ParseCIDR(addr)
			if err != nil {
				return err
			}
			network.IP = ip
			addrs = append(addrs, network)
		}
		interfaces = append(interfaces, netmon.Interface{Interface: dev, AltAddrs: addrs})
	}
	androidInterfaces.Store(&interfaces)
	netmon.UpdateLastKnownDefaultRouteInterface(state.DefaultInterface)
	netmon.UpdateLastKnownDefaultGateway(state.Gateway)
	if s := active.Load(); s.acquire() {
		defer s.work.Done()
		s.node.(*embeddedNode).server.Sys().NetMon.Get().InjectEvent()
	}
	return nil
}
