//go:build linux || darwin

package install

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"hostherd/agent/internal/config"
)

func fakeLauncher(t *testing.T, c config.Config) {
	t.Helper()
	program := launcherProgram(c.InstallDir)
	if err := os.MkdirAll(filepath.Dir(program), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(program, []byte("first version"), 0755); err != nil {
		t.Fatal(err)
	}
}

// Older runners run from the launcher, and macOS remembers it as it is.
func TestUpdatesAndCleanupLeaveTheLauncherAlone(t *testing.T) {
	f, c, _, app := macAppFixture(t, 0)
	fakeLauncher(t, c)
	before, err := os.Stat(app)
	if err != nil {
		t.Fatal(err)
	}
	// 0.1.11 and older kept a link to a release's app here.
	if err = os.Symlink(filepath.Join(c.InstallDir, "releases", "0.9.0", macAppName), filepath.Join(c.InstallDir, macAppName)); err != nil {
		t.Fatal(err)
	}
	if err = f.i.bundleRunner(context.Background(), c); err != nil {
		t.Fatal(err)
	}
	if target, _ := os.Readlink(filepath.Join(c.InstallDir, macAppName)); target != launcherApp(c.InstallDir) {
		t.Fatalf("link %s", target)
	}
	c.Version, c.Generation = "2.0.0", "2.0.0"
	if err = f.i.cleanup(context.Background(), c); err != nil {
		t.Fatal(err)
	}
	if _, err = os.Stat(filepath.Join(c.InstallDir, "releases", "1.0.0")); !os.IsNotExist(err) {
		t.Fatalf("old release: %v", err)
	}
	after, err := os.Stat(app)
	if err != nil || !os.SameFile(before, after) || !after.ModTime().Equal(before.ModTime()) {
		t.Fatalf("launcher changed: %v", err)
	}
}

func TestUpdateSucceedsWithAnUnusableLauncher(t *testing.T) {
	f, next, bare, app := macAppFixture(t, 0)
	fakeLauncher(t, next)
	f.program = ""
	f.i.runnerReady = func(context.Context, config.Config) error {
		if f.program == app {
			return fmt.Errorf("failed")
		}
		return nil
	}
	f.i.agentReady = func(context.Context, config.Config) error { return nil }
	path := filepath.Join(t.TempDir(), "config.json")
	previous := next
	previous.Version, previous.Generation = "0.9.0", "0.9.0"
	if err := f.i.activate(context.Background(), path, previous, next, bare); err != nil {
		t.Fatal(err)
	}
	if f.program != bare || f.plistProgram() != bare {
		t.Fatalf("runs %s, starts %s", f.program, f.plistProgram())
	}
}

func TestLaunch(t *testing.T) {
	root := t.TempDir()
	release := filepath.Join(root, "releases", "1.0.0")
	if err := os.MkdirAll(release, 0755); err != nil {
		t.Fatal(err)
	}
	binary, out := filepath.Join(release, "hostherd"), filepath.Join(root, "out")
	script := "#!/bin/sh\ntrap 'echo stopped >> \"$2\"; exit 0' TERM\necho \"$1\" > \"$2\"\n[ \"$1\" != fail ] || exit 3\n[ \"$1\" = wait ] || exit 0\nwhile :; do sleep 0.05; done\n"
	if err := os.WriteFile(binary, []byte(script), 0755); err != nil {
		t.Fatal(err)
	}
	if err := launch(context.Background(), root, []string{binary, "runner", out}); err != nil {
		t.Fatal(err)
	}
	// launchd restarts a runner that failed, so its result must reach launchd.
	if err := launch(context.Background(), root, []string{binary, "fail", out}); err == nil {
		t.Fatal("failure was hidden")
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	ended := make(chan error, 1)
	go func() { ended <- launch(ctx, root, []string{binary, "wait", out}) }()
	want := func(text string) {
		t.Helper()
		for deadline := time.Now().Add(5 * time.Second); ; time.Sleep(10 * time.Millisecond) {
			if b, _ := os.ReadFile(out); string(b) == text {
				return
			} else if time.Now().After(deadline) {
				t.Fatalf("output %q", b)
			}
		}
	}
	want("wait\n")
	cancel()
	if err := <-ended; err != nil {
		t.Fatal(err)
	}
	want("wait\nstopped\n")
	for _, program := range []string{"/bin/sh", root + "/releases/1.0.0/../../x/hostherd", root + "/releases/hostherd", root + "/releases/1.0.0/other", "releases/1.0.0/hostherd"} {
		if err := launch(context.Background(), root, []string{program}); err == nil || !strings.HasPrefix(err.Error(), "usage") {
			t.Fatalf("%s: %v", program, err)
		}
	}
}
