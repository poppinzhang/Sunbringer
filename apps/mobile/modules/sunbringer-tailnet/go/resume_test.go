package tailnet

import (
	"testing"

	"tailscale.com/ipn"
	"tailscale.com/ipn/ipnstate"
)

func TestResumeKeepsPendingEnrollment(t *testing.T) {
	f := &fakeNode{state: ipnstate.Status{BackendState: ipn.NeedsLogin.String()}}
	fakeSession(t, t.TempDir(), ipn.DefaultControlURL, f)
	if _, err := Status(); err != nil {
		t.Fatal(err)
	}
	f.state.AuthURL = "https://control.example/register/device"
	for _, long := range []bool{false, true} {
		Resume(long)
		if got, err := Status(); err != nil || got != `{"state":"needsLogin","loginUrl":"https://control.example/register/device"}` {
			t.Fatalf("pending enrollment after resume: %s, %v", got, err)
		}
	}
	if f.logins.Load() != 1 {
		t.Fatal("requested a second interactive login")
	}
}
