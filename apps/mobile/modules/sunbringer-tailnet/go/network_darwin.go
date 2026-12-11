package tailnet

import "syscall"

func init() {
	// Darwin rejects listen(2) on a defunct socket even when Go still has an
	// open descriptor and has received no error from accept (Apple TN2277).
	listeningFD = func(fd uintptr) bool { return syscall.Listen(int(fd), syscall.SOMAXCONN) == nil }
}
