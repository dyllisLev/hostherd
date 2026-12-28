//go:build linux || darwin

package install

import (
	"context"
	"embed"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"time"

	"hostherd/agent/internal/config"
)

// macOS records a privacy permission (Accessibility, Screen Recording, ...) for
// a bare executable under its path, and for an app bundle under its bundle
// identifier. The runner therefore runs from a bundle, whose identifier and
// signing certificate stay the same while the version and path change.
//
// A release remains a single executable. Its signature already covers these two
// files, so both must be exactly the ones the release build signed with.
//
//go:embed macapp/Info.plist macapp/CodeResources
var macAppFiles embed.FS

const macAppName = "Hostherd.app"
const macAppExecutable = macAppName + "/Contents/MacOS/hostherd"

const lsregister = "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister"

// bundleRunner moves the selected runner into its app bundle. Every update
// starts a new runner from the bare executable, because the installed version
// carries it out; the new agent calls this before it accepts work, while that
// runner is idle. Older runners and a busy one are left alone.
func (i *installer) bundleRunner(ctx context.Context, c config.Config) error {
	release := filepath.Join(c.InstallDir, "releases", c.Generation)
	bare, app := filepath.Join(release, "hostherd"), filepath.Join(release, macAppExecutable)
	if err := stageMacApp(release); err != nil {
		return fmt.Errorf("create %s: %w", macAppName, err)
	}
	// A stable place to pick the app from in System Settings.
	link, bundle := filepath.Join(c.InstallDir, macAppName), filepath.Join(release, macAppName)
	if target, err := os.Readlink(link); err != nil || target != bundle {
		if err = atomicSymlink(bundle, link); err != nil {
			return err
		}
	}
	unit := runnerUnit(c.Generation)
	job, err := i.run(ctx, "/bin/launchctl", "print", i.launchdDomain(unit)+"/"+launchdLabel(unit))
	if err != nil {
		// Not loaded: the login session starts it from the new definition.
		if err = i.writeLaunchdRunner(c, app); err != nil || i.checkLoginSession(ctx) != nil {
			return err
		}
		if _, err = i.startService(ctx, unit); err != nil {
			return err
		}
		return i.runnerReady(ctx, c)
	}
	switch launchdProgram(job) {
	case app:
		return nil
	case bare:
	default:
		return fmt.Errorf("runner %s has an unexpected program", c.Generation)
	}
	health, err := readRunnerHealth(ctx, c.StateDir, c.Generation)
	if err != nil {
		return err
	}
	if !health.OK || health.Version != c.Generation || health.Active == nil || *health.Active != 0 {
		return fmt.Errorf("runner %s is busy; it moves at a later agent start", c.Generation)
	}
	if err = i.replaceRunner(ctx, c, app); err == nil {
		return nil
	}
	// Permissions matter less than a working runner.
	restoreCtx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()
	if restoreErr := i.replaceRunner(restoreCtx, c, bare); restoreErr != nil {
		return fmt.Errorf("start from the app: %w; restoring the runner also failed: %w", err, restoreErr)
	}
	return fmt.Errorf("start from the app: %w; the runner was restored", err)
}

// replaceRunner restarts an idle runner with another program.
func (i *installer) replaceRunner(ctx context.Context, c config.Config, binary string) error {
	if err := i.writeLaunchdRunner(c, binary); err != nil {
		return err
	}
	unit := runnerUnit(c.Generation)
	target := i.launchdDomain(unit) + "/" + launchdLabel(unit)
	// bootout may return before the process has ended, so its result says little.
	_, stopErr := i.run(ctx, "/bin/launchctl", "bootout", target)
	stopped, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	if err := poll(stopped, func() error {
		if _, err := i.run(stopped, "/bin/launchctl", "print", target); err == nil {
			return errors.New("the runner is still loaded")
		}
		return nil
	}); err != nil {
		return errors.Join(stopErr, err)
	}
	if err := i.checkLoginSession(ctx); err != nil {
		return err
	}
	started, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	// launchd can refuse a label for a moment after it was unloaded.
	if err := poll(started, func() error {
		_, err := i.startService(started, unit)
		return err
	}); err != nil {
		return err
	}
	return i.runnerReady(ctx, c)
}

// agentApp returns the bundled copy of the running agent, or "" when the agent
// already runs from it or is not the selected release.
func agentApp(executable string, c config.Config) (string, error) {
	resolved, err := filepath.EvalSymlinks(executable)
	if err != nil {
		return "", err
	}
	installDir, err := filepath.EvalSymlinks(c.InstallDir)
	if err != nil {
		return "", err
	}
	release := filepath.Join(installDir, "releases", c.Generation)
	if resolved != filepath.Join(release, "hostherd") {
		return "", nil
	}
	return filepath.Join(release, macAppExecutable), stageMacApp(release)
}

// launchdProgram is the executable of a job printed by launchctl.
func launchdProgram(b []byte) string {
	depth := 0
	for _, line := range strings.Split(string(b), "\n") {
		line = strings.TrimSpace(line)
		if value, ok := strings.CutPrefix(line, "program = "); ok && depth == 1 {
			return value
		}
		if strings.HasSuffix(line, "{") {
			depth++
		}
		if line == "}" {
			depth--
		}
	}
	return ""
}

// stageMacApp creates the bundle next to the release executable. The final
// rename makes an existing bundle a complete one.
func stageMacApp(release string) error {
	destination := filepath.Join(release, macAppName)
	if _, err := os.Lstat(destination); err == nil || !os.IsNotExist(err) {
		return err
	}
	temporary, err := os.MkdirTemp(release, ".app-*")
	if err != nil {
		return err
	}
	defer os.RemoveAll(temporary)
	contents := filepath.Join(temporary, "Contents")
	// The agent's umask is 0077; the execution account must reach the program.
	for _, dir := range []string{temporary, contents, filepath.Join(contents, "MacOS"), filepath.Join(contents, "_CodeSignature")} {
		if err = os.Mkdir(dir, 0755); err != nil && !os.IsExist(err) {
			return err
		}
		if err = os.Chmod(dir, 0755); err != nil {
			return err
		}
	}
	for name, path := range map[string]string{"macapp/Info.plist": "Info.plist", "macapp/CodeResources": "_CodeSignature/CodeResources"} {
		source, err := macAppFiles.Open(name)
		if err != nil {
			return err
		}
		if err = writeSynced(filepath.Join(contents, path), source, 0644); err != nil {
			return err
		}
	}
	source, err := os.Open(filepath.Join(release, "hostherd"))
	if err != nil {
		return err
	}
	defer source.Close()
	if err = writeSynced(filepath.Join(contents, "MacOS", "hostherd"), source, 0755); err != nil {
		return err
	}
	if err = os.Rename(temporary, destination); err != nil {
		return err
	}
	return syncDir(release)
}

func writeSynced(path string, source io.Reader, mode os.FileMode) error {
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	_, err = io.Copy(f, source)
	if err == nil {
		err = f.Chmod(mode)
	}
	if err == nil {
		err = f.Sync()
	}
	return errors.Join(err, f.Close())
}

// lockUpdates waits for an update or cleanup to finish. The updater that
// started this agent still holds the lock until it has seen the ready marker.
func lockUpdates(ctx context.Context, c config.Config) (*os.File, error) {
	lock, err := os.OpenFile(filepath.Join(filepath.Dir(c.StateDir), "update.lock"), os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return nil, err
	}
	if err = poll(ctx, func() error { return syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB) }); err != nil {
		lock.Close()
		return nil, err
	}
	return lock, nil
}

// RefreshOwnRunner makes the app this runner belongs to known to the user's
// session, so System Settings and tccutil find it by its identifier. On Linux
// there is nothing to do.
func RefreshOwnRunner(ctx context.Context, _, _ string) error {
	if runtime.GOOS != "darwin" {
		return nil
	}
	executable, err := os.Executable()
	if err != nil {
		return err
	}
	bundle, ok := strings.CutSuffix(executable, strings.TrimPrefix(macAppExecutable, macAppName))
	if !ok {
		return nil
	}
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	return exec.CommandContext(ctx, lsregister, "-f", bundle).Run()
}
