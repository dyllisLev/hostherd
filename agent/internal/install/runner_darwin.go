//go:build darwin

package install

import (
	"context"
	"os"
	"syscall"
	"time"

	"hostherd/agent/internal/config"
)

// ProtectRunners concerns Linux memory settings only.
func ProtectRunners(context.Context, config.Config) error { return nil }

func (i *installer) handOverOutput(context.Context, string) {}

// BundleRunner runs the selected runner from the launcher app, so that privacy
// permissions survive updates. It must run before the agent accepts work.
func BundleRunner(ctx context.Context, c config.Config) error {
	if os.Geteuid() != 0 {
		return nil
	}
	if err := validInstalledConfig(c); err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, 90*time.Second)
	defer cancel()
	lockCtx, cancelLock := context.WithTimeout(ctx, 30*time.Second)
	defer cancelLock()
	lock, err := lockUpdates(lockCtx, c)
	if err != nil {
		return err
	}
	defer lock.Close() // Also releases the lock.
	i, err := installerFor(c.ExecutionUser)
	if err != nil {
		return err
	}
	return i.bundleRunner(ctx, c)
}

// EnterApp continues the communication agent as an app with the runner's
// identity, so that macOS never sees a second program. The "current" link names the bare
// executable, which older versions need for an update and a rollback. The
// process keeps its PID, which the updater waits for. It returns only when
// there is nothing to do or on failure; the agent then runs as it is.
func EnterApp(c config.Config) error {
	if os.Geteuid() != 0 || c.InstallDir != defaultInstallDir {
		return nil
	}
	executable, err := os.Executable()
	if err != nil {
		return err
	}
	app, err := agentApp(executable, c)
	if err != nil || app == "" {
		return err
	}
	return syscall.Exec(app, append([]string{app}, os.Args[1:]...), os.Environ())
}
