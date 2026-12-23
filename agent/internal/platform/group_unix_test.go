//go:build linux || darwin

package platform

import (
	"os"
	"os/exec"
	"syscall"
	"testing"
	"time"
)

// A closed Exited with a live process of the same number means that the number
// was reused after the job's own group had ended.
func TestGroupLeavesReusedNumbersAlone(t *testing.T) {
	cmd := exec.Command("sleep", "30")
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { cmd.Process.Kill(); cmd.Wait() }()
	reaped := make(chan struct{})
	close(reaped)
	other := Group{PID: cmd.Process.Pid, Exited: reaped}
	if err := other.Terminate(true); err != nil || !other.WaitGone(time.Second) {
		t.Fatal("a reused number was taken for the job", err)
	}
	time.Sleep(50 * time.Millisecond)
	own := Group{PID: cmd.Process.Pid, Exited: make(chan struct{})}
	if own.WaitGone(100 * time.Millisecond) {
		t.Fatal("the unrelated process was ended")
	}
}

func TestDrainDetachedOutlivesTheReader(t *testing.T) {
	read, write, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	if err = DrainDetached(read); err != nil {
		t.Fatal(err)
	}
	read.Close()
	write.SetWriteDeadline(time.Now().Add(10 * time.Second))
	// More than a pipe buffer: it fails or blocks unless something still reads.
	if n, err := write.Write(make([]byte, 1<<20)); err != nil {
		t.Fatal(n, err)
	}
	write.Close()
}
