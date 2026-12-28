//go:build linux

package install

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"golang.org/x/sys/unix"
	"hostherd/agent/internal/config"
	"hostherd/agent/internal/platform"
)

// Runners since this version start jobs with the ordinary OOM score. The jobs
// of an older runner would inherit a protected one.
const oomScoreSince = "0.1.8"

// ProtectRunners adds the memory settings to runner units that lack them. An
// update is carried out by the previous version, which writes the unit of the
// new runner without them, so the new agent completes it when it starts.
func ProtectRunners(ctx context.Context, c config.Config) error {
	if os.Geteuid() != 0 {
		return nil
	}
	return newInstaller().protectRunners(ctx)
}

func (i *installer) protectRunners(ctx context.Context) error {
	units, err := filepath.Glob(filepath.Join(i.unitDir, runnerUnit("*")))
	if err != nil {
		return err
	}
	changed := false
	var failures []error
	for _, path := range units {
		unit := filepath.Base(path)
		b, err := os.ReadFile(path)
		if err != nil {
			failures = append(failures, err)
			continue
		}
		body, missing := string(b), ""
		if !strings.Contains(body, "\nOOMPolicy=") {
			missing = oomPolicy
		}
		generation := strings.TrimSuffix(strings.TrimPrefix(unit, "hostherd-runner-"), ".service")
		if cmp, err := CompareVersions(generation, oomScoreSince); err == nil && cmp >= 0 && !strings.Contains(body, "\nOOMScoreAdjust=") {
			missing += oomScore
			// systemd applies the score at the next start; set it now as well.
			if pid, err := i.mainPID(ctx, unit); err == nil {
				// Unprivileged containers may not lower the score; systemd ignores that too.
				if err = platform.ProtectRunner(pid); err != nil && !os.IsPermission(err) {
					failures = append(failures, err)
				}
			}
		}
		if missing == "" || !strings.Contains(body, "\n[Service]\n") {
			continue
		}
		if err = i.writeUnit(unit, strings.Replace(body, "\n[Service]\n", "\n[Service]\n"+missing, 1)); err != nil {
			failures = append(failures, err)
			continue
		}
		changed = true
	}
	if changed {
		// systemd uses the new OOM policy for running services after a reload.
		if _, err = i.reloadServices(ctx); err != nil {
			failures = append(failures, err)
		}
	}
	return errors.Join(failures...)
}

func (i *installer) mainPID(ctx context.Context, unit string) (int, error) {
	b, err := i.run(ctx, "systemctl", "show", "--property=MainPID", "--value", unit)
	if err != nil {
		return 0, err
	}
	pid, err := strconv.Atoi(strings.TrimSpace(string(b)))
	if err != nil || pid <= 0 {
		return 0, fmt.Errorf("%s has no running process", unit)
	}
	return pid, nil
}

// handOverOutput keeps daemons of finished jobs alive when an idle runner is
// retired. Runners before 0.1.8 still discard the output of such daemons
// themselves; stopping them would break that output. Each open one moves to a
// small process outside every Hostherd service, which ends with the daemon.
// It is best effort: a runner is not kept forever for it.
func (i *installer) handOverOutput(ctx context.Context, unit string) {
	if i.launchd {
		return
	}
	pid, err := i.mainPID(ctx, unit)
	if err != nil {
		return
	}
	for _, output := range heldOutputs(pid) {
		if err := drainInScope(ctx, output); err != nil {
			fmt.Fprintf(os.Stderr, "hand over output of %s: %v\n", unit, err)
		}
		output.Close()
	}
}

// heldOutputs duplicates the read ends of pipes and the terminals that the
// process has open. An idle runner has them only for leftover daemons.
func heldOutputs(pid int) []*os.File {
	process, err := unix.PidfdOpen(pid, 0)
	if err != nil {
		return nil
	}
	defer unix.Close(process)
	dir := filepath.Join("/proc", strconv.Itoa(pid))
	entries, err := os.ReadDir(filepath.Join(dir, "fd"))
	if err != nil {
		return nil
	}
	var outputs []*os.File
	for _, entry := range entries {
		fd, err := strconv.Atoi(entry.Name())
		if err != nil {
			continue
		}
		target, err := os.Readlink(filepath.Join(dir, "fd", entry.Name()))
		if err != nil || !strings.HasPrefix(target, "pipe:[") && filepath.Base(target) != "ptmx" {
			continue
		}
		copied, err := unix.PidfdGetfd(process, fd, 0)
		if err != nil {
			continue
		}
		flags, err := unix.FcntlInt(uintptr(copied), unix.F_GETFL, 0)
		if err != nil || flags&unix.O_ACCMODE == unix.O_WRONLY || unix.SetNonblock(copied, false) != nil {
			unix.Close(copied)
			continue
		}
		outputs = append(outputs, os.NewFile(uintptr(copied), target))
	}
	return outputs
}

// drainInScope starts cat in a systemd scope of its own and returns once it is
// there: stopping or restarting the agent must not end it.
func drainInScope(ctx context.Context, output *os.File) error {
	cat, err := exec.LookPath("cat")
	if err != nil {
		return err
	}
	scope := "hostherd-drain-" + strconv.FormatInt(time.Now().UnixNano(), 10) + ".scope"
	cmd := exec.Command("systemd-run", "--quiet", "--collect", "--scope", "--unit="+scope, cat)
	cmd.Stdin = output
	if err = cmd.Start(); err != nil {
		return err
	}
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	return poll(ctx, func() error {
		select {
		case <-done:
			return nil // The daemon ended already, or nothing can be done.
		default:
		}
		b, err := os.ReadFile(fmt.Sprintf("/proc/%d/cgroup", cmd.Process.Pid))
		if err == nil && !strings.Contains(string(b), scope) {
			err = errors.New("not in its scope yet")
		}
		return err
	})
}

// BundleRunner concerns macOS privacy permissions only.
func BundleRunner(context.Context, config.Config) error { return nil }

// EnterApp concerns macOS privacy permissions only.
func EnterApp(config.Config) error { return nil }
