//go:build linux || darwin

package install

import (
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"

	"hostherd/agent/internal/config"
)

// macOS attributes what a job does to the program launchd started, also when
// that program only started the runner. Besides the permissions, which follow
// the app's identity, it remembers some answers by the app's path. So
// every runner is a child of one app that updates never touch: the launcher,
// created once from the release that was installed then.
//
// Replacing it would move an app that older runners still run from, so a change
// to Launch reaches only new installations. Keep it minimal.

func launcherApp(installDir string) string { return filepath.Join(installDir, "app", macAppName) }

func launcherProgram(installDir string) string {
	return filepath.Join(installDir, "app", macAppExecutable)
}

func releaseBinary(c config.Config) string {
	return filepath.Join(c.InstallDir, "releases", c.Generation, "hostherd")
}

// stageLauncher creates the launcher unless there is one.
func stageLauncher(c config.Config) error {
	dir := filepath.Dir(launcherApp(c.InstallDir))
	// The agent's umask is 0077; the execution account must reach the program.
	if err := os.Mkdir(dir, 0755); err != nil && !os.IsExist(err) {
		return err
	}
	if err := os.Chmod(dir, 0755); err != nil {
		return err
	}
	if err := stageMacApp(releaseBinary(c), dir); err != nil {
		return err
	}
	// A stable place to pick the app from in System Settings.
	link, app := filepath.Join(c.InstallDir, macAppName), launcherApp(c.InstallDir)
	if target, err := os.Readlink(link); err == nil && target == app {
		return nil
	}
	return atomicSymlink(app, link)
}

// runnerProgram is the program for a new runner: the launcher if this
// installation has one, otherwise the release itself.
func (i *installer) runnerProgram(c config.Config, binary string) string {
	if i.launchd {
		launcher := launcherProgram(c.InstallDir)
		if _, err := os.Stat(launcher); err == nil {
			return launcher
		}
	}
	return binary
}

// Launch runs a release of this installation until it ends. The end of ctx asks
// it to stop.
func Launch(ctx context.Context, args []string) error {
	go func() {
		if err := RefreshOwnRunner(ctx, "", ""); err != nil {
			log.Printf("register app: %v", err)
		}
	}()
	return launch(ctx, defaultInstallDir, args)
}

func launch(ctx context.Context, installDir string, args []string) error {
	// The app lends its permissions to what it starts, so it starts nothing else.
	if len(args) == 0 || !versionPattern.MatchString(filepath.Base(filepath.Dir(args[0]))) ||
		args[0] != filepath.Join(installDir, "releases", filepath.Base(filepath.Dir(args[0])), "hostherd") {
		return errors.New("usage: hostherd launch INSTALL_DIR/releases/VERSION/hostherd ARGUMENTS")
	}
	cmd := exec.Command(args[0], args[1:]...)
	cmd.Stdin, cmd.Stdout, cmd.Stderr = os.Stdin, os.Stdout, os.Stderr
	if err := cmd.Start(); err != nil {
		return err
	}
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	var err error
	select {
	case err = <-done:
	case <-ctx.Done():
		cmd.Process.Signal(syscall.SIGTERM)
		err = <-done
	}
	if err != nil {
		return fmt.Errorf("%s: %w", args[0], err)
	}
	return nil
}
