//go:build linux || darwin

package install

import (
	"context"
	"fmt"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"

	"hostherd/agent/internal/config"
)

// fakeLaunchd keeps one runner job: the program of the plist it was loaded from.
type fakeLaunchd struct {
	t        *testing.T
	i        *installer
	unit     string
	program  string
	session  bool
	commands []string
}

func (f *fakeLaunchd) run(_ context.Context, _ string, args ...string) ([]byte, error) {
	f.commands = append(f.commands, args[0])
	switch args[0] {
	case "print":
		if args[1] == f.i.runnerDomain {
			if !f.session {
				return nil, fmt.Errorf("no session")
			}
			return nil, nil
		}
		if f.program == "" {
			return nil, fmt.Errorf("not loaded")
		}
		return []byte("gui/501/x = {\n\tprogram = " + f.program + "\n\targuments = {\n\t\tprogram = other\n\t}\n\tpid = 7\n}\n"), nil
	case "bootout":
		f.program = ""
	case "bootstrap":
		f.program = f.plistProgram()
	}
	return nil, nil
}

func (f *fakeLaunchd) plistProgram() string {
	f.t.Helper()
	b, err := os.ReadFile(f.i.servicePath(f.unit))
	if err != nil {
		f.t.Fatal(err)
	}
	_, rest, _ := strings.Cut(string(b), "<key>ProgramArguments</key><array><string>")
	program, _, _ := strings.Cut(rest, "</string>")
	return program
}

func macAppFixture(t *testing.T, active int) (*fakeLaunchd, config.Config, string, string) {
	t.Helper()
	c, _ := launchdTestConfig(t)
	state, err := os.MkdirTemp("/tmp", "mc-") // Short, for the socket path.
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(state) })
	c.StateDir = state
	release := filepath.Join(c.InstallDir, "releases", c.Generation)
	runtimeDir := filepath.Join(state, "runners", c.Generation)
	for _, dir := range []string{release, runtimeDir} {
		if err = os.MkdirAll(dir, 0755); err != nil {
			t.Fatal(err)
		}
	}
	bare := filepath.Join(release, "hostherd")
	if err = os.WriteFile(bare, []byte("program"), 0755); err != nil {
		t.Fatal(err)
	}
	socket, err := net.Listen("unix", filepath.Join(runtimeDir, "runner.sock"))
	if err != nil {
		t.Fatal(err)
	}
	server := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		fmt.Fprintf(w, `{"ok":true,"protocol":1,"version":%q,"active":%d}`, c.Generation, active)
	})}
	go server.Serve(socket)
	t.Cleanup(func() { server.Close() })
	home := t.TempDir()
	i := &installer{launchd: true, unitDir: t.TempDir(), runnerHome: home, runnerDir: filepath.Join(home, "Library", "LaunchAgents"), runnerDomain: "gui/501",
		runnerReady: func(context.Context, config.Config) error { return nil }}
	f := &fakeLaunchd{t: t, i: i, unit: runnerUnit(c.Generation), program: bare, session: true}
	i.run = f.run
	// The updater of the previous version starts the bare executable.
	if err = i.writeLaunchdRunner(c, bare); err != nil {
		t.Fatal(err)
	}
	return f, c, bare, launcherProgram(c.InstallDir)
}

func TestIdleRunnerMovesIntoLauncherOnce(t *testing.T) {
	previous := syscall.Umask(0077) // As in the agent service.
	defer syscall.Umask(previous)
	f, c, bare, app := macAppFixture(t, 0)
	if err := f.i.bundleRunner(context.Background(), c); err != nil {
		t.Fatal(err)
	}
	if f.program != app || f.plistProgram() != app {
		t.Fatalf("runs %s, starts %s", f.program, f.plistProgram())
	}
	bundle := launcherApp(c.InstallDir)
	for name, want := range map[string]os.FileMode{"": 0755, "Contents": 0755, "Contents/MacOS": 0755, "Contents/_CodeSignature": 0755, "Contents/MacOS/hostherd": 0755, "Contents/Info.plist": 0644, "Contents/_CodeSignature/CodeResources": 0644} {
		info, err := os.Stat(filepath.Join(bundle, name))
		if err != nil || info.Mode().Perm() != want {
			t.Fatalf("%s: %v %v", name, info, err)
		}
	}
	b, _ := os.ReadFile(f.i.servicePath(f.unit))
	if want := plistString(app) + plistString("launch") + plistString(bare) + plistString("runner"); !strings.Contains(string(b), want) {
		t.Fatalf("arguments in %s", b)
	}
	if b, _ := os.ReadFile(app); string(b) != "program" {
		t.Fatalf("bundled executable %q", b)
	}
	if b, _ := os.ReadFile(filepath.Join(bundle, "Contents/Info.plist")); !strings.Contains(string(b), "<string>io.hostherd.app</string>") {
		t.Fatal("bundle identifier")
	}
	if target, _ := os.Readlink(filepath.Join(c.InstallDir, macAppName)); target != bundle {
		t.Fatalf("link %s", target)
	}
	f.commands = nil
	if err := f.i.bundleRunner(context.Background(), c); err != nil || strings.Join(f.commands, " ") != "print" {
		t.Fatalf("second start: %v %v", err, f.commands)
	}
	// An administrator moved the launcher away to replace it.
	if err := os.Rename(launcherApp(c.InstallDir), filepath.Join(c.InstallDir, "old.app")); err != nil {
		t.Fatal(err)
	}
	f.commands = nil
	if err := f.i.bundleRunner(context.Background(), c); err != nil || strings.Join(f.commands, " ") != "print" {
		t.Fatalf("start without the launcher: %v %v", err, f.commands)
	}
	if b, _ := os.ReadFile(app); string(b) != "program" {
		t.Fatalf("recreated launcher %q", b)
	}
}

func TestBusyRunnerIsNotRestartedForAppBundle(t *testing.T) {
	f, c, bare, _ := macAppFixture(t, 1)
	if err := f.i.bundleRunner(context.Background(), c); err == nil || !strings.Contains(err.Error(), "busy") {
		t.Fatalf("error %v", err)
	}
	if f.program != bare || f.plistProgram() != bare || strings.Join(f.commands, " ") != "print" {
		t.Fatalf("runs %s after %v", f.program, f.commands)
	}
}

func TestRunnerIsRestoredWhenTheAppDoesNotStart(t *testing.T) {
	f, c, bare, app := macAppFixture(t, 0)
	f.i.runnerReady = func(context.Context, config.Config) error {
		if f.program == app {
			return fmt.Errorf("failed")
		}
		return nil
	}
	if err := f.i.bundleRunner(context.Background(), c); err == nil || !strings.Contains(err.Error(), "restored") {
		t.Fatalf("error %v", err)
	}
	if f.program != bare || f.plistProgram() != bare {
		t.Fatalf("runs %s, starts %s", f.program, f.plistProgram())
	}
}

func TestUnloadedRunnerStartsFromAppAtLogin(t *testing.T) {
	for _, session := range []bool{false, true} {
		f, c, _, app := macAppFixture(t, 0)
		f.program, f.session = "", session
		if err := f.i.bundleRunner(context.Background(), c); err != nil {
			t.Fatal(err)
		}
		if f.plistProgram() != app || (f.program == app) != session {
			t.Fatalf("session %v: runs %q, starts %s", session, f.program, f.plistProgram())
		}
	}
}

func TestUnknownRunnerProgramIsLeftAlone(t *testing.T) {
	f, c, _, _ := macAppFixture(t, 0)
	f.program = "/elsewhere"
	if err := f.i.bundleRunner(context.Background(), c); err == nil {
		t.Fatal("accepted an unknown program")
	}
	if f.program != "/elsewhere" || strings.Join(f.commands, " ") != "print" {
		t.Fatalf("commands %v", f.commands)
	}
}

func TestAgentFindsItsOwnApp(t *testing.T) {
	_, c, bare, _ := macAppFixture(t, 0)
	app := filepath.Join(filepath.Dir(bare), macAppExecutable)
	current := filepath.Join(c.InstallDir, "current") // Links to the bare executable.
	if got, err := agentApp(current, c); err != nil || got != app {
		t.Fatalf("from current: %q %v", got, err)
	}
	if b, err := os.ReadFile(app); err != nil || string(b) != "program" {
		t.Fatalf("app executable %q %v", b, err)
	}
	if got, err := agentApp(app, c); err != nil || got != "" {
		t.Fatalf("from the app: %q %v", got, err)
	}
	c.Generation = "1.1.0" // Another release is selected.
	if got, err := agentApp(bare, c); err != nil || got != "" {
		t.Fatalf("other release: %q %v", got, err)
	}
}

// Bundled generations are retired like bare ones, but a busy one stays.
func TestCleanupRemovesIdleAppGeneration(t *testing.T) {
	for active := range 2 {
		f, c, _, app := macAppFixture(t, active)
		if err := f.i.bundleRunner(context.Background(), c); (err != nil) != (active != 0) {
			t.Fatal(err)
		}
		c.Version, c.Generation = "2.0.0", "2.0.0"
		if err := f.i.cleanup(context.Background(), c); err != nil {
			t.Fatal(err)
		}
		_, releaseErr := os.Stat(filepath.Join(c.InstallDir, "releases", "1.0.0"))
		_, plistErr := os.Stat(f.i.servicePath(f.unit))
		if gone := os.IsNotExist(releaseErr) && os.IsNotExist(plistErr) && f.program == ""; gone != (active == 0) {
			t.Fatalf("active %d: release %v, plist %v, runs %q (%s)", active, releaseErr, plistErr, f.program, app)
		}
	}
}
