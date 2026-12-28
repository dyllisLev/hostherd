//go:build linux || darwin

package runner

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"

	"hostherd/agent/internal/model"
	"hostherd/agent/internal/store"
)

func TestBackgroundChildDoesNotHoldJobOpen(t *testing.T) {
	root := shortRoot(t)
	r := newTestRunner(t, root, "1.0.0")
	start := time.Now()
	job, err := r.Start(model.StartParams{ID: testID(80), Path: root, Cmd: "printf before; sleep 30 & printf after"}, "job")
	if err != nil {
		t.Fatal(err)
	}
	defer syscall.Kill(-job.PID, syscall.SIGKILL)
	if job = waitCompleted(t, root, testID(80)); job.Status != "completed" || time.Since(start) > 6*time.Second {
		t.Fatalf("%+v after %v", job, time.Since(start))
	}
	if got := readAll(t, root, testID(80)); got != "beforeafter" {
		t.Fatalf("output %q", got)
	}
}

func TestTerminalEndsWithDisownedChild(t *testing.T) {
	root := shortRoot(t)
	r := newTestRunner(t, root, "1.0.0")
	if _, err := r.Start(model.StartParams{ID: testID(81), Path: root}, "terminal"); err != nil {
		t.Fatal(err)
	}
	if err := r.Input(testID(81), "sleep 30 & echo $! > child.pid; printf '\\nLEFT\\n'; exit\r", false); err != nil {
		t.Fatal(err)
	}
	defer func() {
		var pid int
		if b, err := os.ReadFile(filepath.Join(root, "child.pid")); err == nil {
			if fmt.Sscan(string(b), &pid); pid > 0 {
				syscall.Kill(pid, syscall.SIGKILL)
			}
		}
	}()
	waitOutput(t, root, testID(81), "LEFT")
	if job := waitCompleted(t, root, testID(81)); job.Status == "running" {
		t.Fatalf("%+v", job)
	}
}

func childPID(t *testing.T, root string) int {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		var pid int
		if b, err := os.ReadFile(filepath.Join(root, "child.pid")); err == nil {
			if fmt.Sscan(string(b), &pid); pid > 0 {
				return pid
			}
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("child did not start")
	return 0
}

func TestCancelEndsChildrenThatIgnoreTermination(t *testing.T) {
	previous := terminateGrace
	terminateGrace = 500 * time.Millisecond
	defer func() { terminateGrace = previous }()
	root := shortRoot(t)
	r := newTestRunner(t, root, "1.0.0")
	cmd := "(trap '' TERM; echo ready > trapped; while :; do sleep 0.05; done) & echo $! > child.pid; wait"
	if _, err := r.Start(model.StartParams{ID: testID(82), Path: root, Cmd: cmd}, "job"); err != nil {
		t.Fatal(err)
	}
	pid := childPID(t, root)
	defer syscall.Kill(pid, syscall.SIGKILL)
	for deadline := time.Now().Add(5 * time.Second); time.Now().Before(deadline); time.Sleep(10 * time.Millisecond) {
		if _, err := os.Stat(filepath.Join(root, "trapped")); err == nil {
			break
		}
	}
	if err := r.Cancel(testID(82)); err != nil {
		t.Fatal(err)
	}
	if job := waitCompleted(t, root, testID(82)); job.Status != "interrupted" {
		t.Fatalf("%+v", job)
	}
	if err := syscall.Kill(pid, 0); err != syscall.ESRCH {
		t.Fatal("child outlived the cancelled job", err)
	}
}

func TestTimeoutLeavesBackgroundOfCompletedJobAlone(t *testing.T) {
	root := shortRoot(t)
	r := newTestRunner(t, root, "1.0.0")
	// The shell ends at once; the timeout passes while the child still holds the output.
	if _, err := r.Start(model.StartParams{ID: testID(83), Path: root, Cmd: "sleep 30 & echo $! > child.pid", TimeoutMs: 1000}, "job"); err != nil {
		t.Fatal(err)
	}
	pid := childPID(t, root)
	defer syscall.Kill(pid, syscall.SIGKILL)
	if job := waitCompleted(t, root, testID(83)); job.Status != "completed" {
		t.Fatalf("%+v", job)
	}
	if err := syscall.Kill(pid, 0); err != nil {
		t.Fatal("background child ended", err)
	}
}

func TestUnreadableRecordDoesNotStopTheRunner(t *testing.T) {
	root := shortRoot(t)
	broken, running, blocked := testID(84), testID(85), testID(86)
	for _, id := range []string{broken, running, blocked} {
		if err := os.MkdirAll(store.JobDir(root, id), 0700); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(store.JobDir(root, broken), "meta.json"), make([]byte, 64), 0600); err != nil {
		t.Fatal(err)
	}
	if err := store.WriteRecord(root, model.Record{Owner: "1.0.0", Job: model.Job{ID: running, Kind: "job", Status: "running"}}); err != nil {
		t.Fatal(err)
	}
	// A directory in place of the record is a problem that may go away.
	meta := filepath.Join(store.JobDir(root, blocked), "meta.json")
	if err := os.Mkdir(meta, 0700); err != nil {
		t.Fatal(err)
	}
	r := newTestRunner(t, root, "1.0.0")
	if record, err := store.ReadRecord(root, running); err != nil || record.Job.Status != "interrupted" {
		t.Fatalf("%+v %v", record, err)
	}
	if !store.Quarantined(root, broken) || store.Quarantined(root, blocked) {
		t.Fatal("wrong records set aside")
	}
	if _, err := r.Start(model.StartParams{ID: broken, Path: root, Cmd: "true"}, "job"); err == nil {
		t.Fatal("a job ID with a lost record ran again")
	}
	if len(r.unrecovered) != 1 {
		t.Fatal("retry list", r.unrecovered)
	}
	if err := os.Remove(meta); err != nil {
		t.Fatal(err)
	}
	if err := store.WriteRecord(root, model.Record{Owner: "1.0.0", Job: model.Job{ID: blocked, Kind: "job", Status: "running"}}); err != nil {
		t.Fatal(err)
	}
	r.recoverJobs(false)
	if record, err := store.ReadRecord(root, blocked); err != nil || record.Job.Status != "interrupted" || len(r.unrecovered) != 0 {
		t.Fatalf("not retried: %+v %v", record, err)
	}
}

func TestUnresponsiveWorkdirDoesNotBlockOtherJobs(t *testing.T) {
	root := shortRoot(t)
	r := newTestRunner(t, root, "1.0.0")
	release, checking := make(chan struct{}), make(chan struct{})
	previousCheck, previousTimeout := checkWorkdir, workdirTimeout
	workdirTimeout = 2 * time.Second
	checkWorkdir = func(path string) error {
		if path == "/unresponsive" {
			close(checking)
			<-release
		}
		return previousCheck(path)
	}
	hung := make(chan error, 1)
	go func() {
		_, err := r.Start(model.StartParams{ID: testID(87), Path: "/unresponsive", Cmd: "true"}, "job")
		hung <- err
	}()
	<-checking
	if _, err := r.Start(model.StartParams{ID: testID(88), Path: root, Cmd: "true"}, "job"); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-hung:
		t.Fatal("the other job waited for the check", err)
	default:
	}
	err := <-hung
	var rpcErr *model.RPCError
	if !errors.As(err, &rpcErr) || rpcErr.Code != "INVALID_WORKDIR" {
		t.Fatal(err)
	}
	close(release)
	for len(workdirChecks) > 0 {
		time.Sleep(time.Millisecond)
	}
	checkWorkdir, workdirTimeout = previousCheck, previousTimeout
}

// A runner whose macOS app was killed finishes its jobs before it makes room.
func TestRunnerWithoutItsLauncherEndsOnlyWhenIdle(t *testing.T) {
	r, err := New(t.TempDir(), "1.0.0", "1.0.0")
	if err != nil {
		t.Fatal(err)
	}
	defer store.Unlock(r.lock)
	r.launcher = 0
	if r.abandoned() {
		t.Fatal("started directly")
	}
	r.launcher = os.Getppid()
	if r.abandoned() {
		t.Fatal("launcher is alive")
	}
	r.launcher = -1 // Not the parent: the launcher has ended.
	r.activeCount.Store(1)
	if r.abandoned() {
		t.Fatal("a job is running")
	}
	r.activeCount.Store(0)
	if !r.abandoned() {
		t.Fatal("an idle runner stays")
	}
}
