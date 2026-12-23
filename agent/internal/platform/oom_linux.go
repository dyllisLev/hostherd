//go:build linux

package platform

import (
	"os"
	"strconv"
	"strings"
	"sync"
)

// RunnerOOMScore makes the kernel pick the runner late when memory runs out.
// The jobs it starts keep the ordinary score.
const RunnerOOMScore = -500

var oomScoreMu sync.Mutex

// StartWithoutProtection runs start, which forks a child, while this process
// has the ordinary OOM score, so the child does not inherit the runner's
// protected one. An unprivileged process may return to the score the service
// manager gave it, but not go below.
func StartWithoutProtection(start func() error) error {
	oomScoreMu.Lock()
	defer oomScoreMu.Unlock()
	const path = "/proc/self/oom_score_adj"
	b, err := os.ReadFile(path)
	if err != nil {
		return start()
	}
	score := strings.TrimSpace(string(b))
	if n, err := strconv.Atoi(score); err != nil || n >= 0 {
		return start()
	}
	if os.WriteFile(path, []byte("0"), 0) == nil {
		defer os.WriteFile(path, []byte(score), 0)
	}
	return start()
}

// ProtectRunner gives a running runner the score its unit sets at start.
func ProtectRunner(pid int) error {
	return os.WriteFile("/proc/"+strconv.Itoa(pid)+"/oom_score_adj", []byte(strconv.Itoa(RunnerOOMScore)), 0)
}
