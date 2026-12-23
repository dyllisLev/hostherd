//go:build linux

package install

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"

	"golang.org/x/sys/unix"
	"hostherd/agent/internal/config"
)

func TestRunnerUnitSettingsAreCompletedAfterAnUpdate(t *testing.T) {
	c, _ := testConfig(t)
	var reloads int
	i := &installer{unitDir: t.TempDir(), run: func(_ context.Context, _ string, args ...string) ([]byte, error) {
		if args[0] == "daemon-reload" {
			reloads++
			return nil, nil
		}
		return nil, errors.New("not running")
	}}
	c.Generation = "0.1.8"
	complete, err := runnerDefinition(c, "/opt/hostherd/releases/0.1.8/hostherd")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(complete, "\nOOMPolicy=continue\n") || !strings.Contains(complete, "\nOOMScoreAdjust=-500\n") {
		t.Fatal(complete)
	}
	// What the updater of an earlier version writes.
	earlier := strings.Replace(complete, oomPolicy+oomScore, "", 1)
	for _, version := range []string{"0.1.6", "0.1.8"} {
		if err := os.WriteFile(filepath.Join(i.unitDir, runnerUnit(version)), []byte(earlier), 0644); err != nil {
			t.Fatal(err)
		}
	}
	for range 2 { // The second start finds nothing to do.
		if err := i.protectRunners(context.Background()); err != nil {
			t.Fatal(err)
		}
	}
	if reloads != 1 {
		t.Fatal("reloads", reloads)
	}
	for version, score := range map[string]int{"0.1.6": 0, "0.1.8": 1} {
		b, err := os.ReadFile(filepath.Join(i.unitDir, runnerUnit(version)))
		if err != nil {
			t.Fatal(err)
		}
		body := string(b)
		if strings.Count(body, "\nOOMPolicy=continue\n") != 1 || strings.Count(body, "\nOOMScoreAdjust=-500\n") != score {
			t.Fatalf("%s:\n%s", version, body)
		}
		if rest := strings.Replace(strings.Replace(body, oomPolicy, "", 1), oomScore, "", 1); rest != earlier {
			t.Fatalf("%s: other settings changed:\n%s", version, body)
		}
	}
}

func TestIdleRunnerOutputsAreFoundForHandover(t *testing.T) {
	read, write, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	defer write.Close()
	holder := exec.Command("sleep", "30")
	holder.Stdin = read
	if err = holder.Start(); err != nil {
		t.Fatal(err)
	}
	read.Close()
	defer func() { holder.Process.Kill(); holder.Wait() }()
	process, err := unix.PidfdOpen(holder.Process.Pid, 0)
	if err != nil {
		t.Skip(err)
	}
	probe, err := unix.PidfdGetfd(process, 0, 0)
	unix.Close(process)
	if err != nil {
		t.Skip("taking a descriptor is not permitted here:", err)
	}
	unix.Close(probe)
	own, err := write.Stat()
	if err != nil {
		t.Fatal(err)
	}
	// A test environment may leave other pipes open in every child.
	var held *os.File
	for _, output := range heldOutputs(holder.Process.Pid) {
		if info, err := output.Stat(); err == nil && os.SameFile(info, own) && held == nil {
			held = output
			continue
		}
		output.Close()
	}
	if held == nil {
		t.Fatal("the pipe was not found")
	}
	holder.Process.Kill()
	holder.Wait()
	if _, err = write.Write([]byte("still read")); err != nil {
		t.Fatal(err)
	}
	held.Close()
	if _, err = write.Write([]byte("x")); !errors.Is(err, syscall.EPIPE) {
		t.Fatal("unexpected other reader", err)
	}
}

func TestUnfinishedEnrollmentIsReused(t *testing.T) {
	status := http.StatusUpgradeRequired
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/agent" || r.Header.Get("Authorization") != "Bearer test-secret" {
			t.Errorf("unexpected request %s", r.URL.Path)
		}
		w.WriteHeader(status)
	}))
	defer server.Close()
	c, path := testConfig(t)
	c.URL = server.URL
	save := func(installing bool) {
		c.Installing = installing
		if err := config.Save(path, c); err != nil {
			t.Fatal(err)
		}
	}
	find := func(path, account string, started bool) (*config.Config, error) {
		return unfinishedEnrollment(context.Background(), path, server.URL, account, started)
	}
	if stored, err := find(filepath.Join(t.TempDir(), "none"), c.ExecutionUser, false); stored != nil || err != nil {
		t.Fatal(stored, err)
	}
	save(false)
	if _, err := find(path, c.ExecutionUser, true); err == nil || !strings.Contains(err.Error(), "already enrolled") {
		t.Fatal(err)
	}
	// Failed under a version that did not mark it.
	if stored, err := find(path, c.ExecutionUser, false); err != nil || stored == nil {
		t.Fatal(stored, err)
	}
	save(true)
	if stored, err := find(path, c.ExecutionUser, true); err != nil || stored == nil || stored.Token != c.Token {
		t.Fatal(stored, err)
	}
	if _, err := find(path, c.ExecutionUser+"-other", true); err == nil {
		t.Fatal("reused for another account")
	}
	if stored, err := unfinishedEnrollment(context.Background(), path, "https://another.example", c.ExecutionUser, true); stored != nil || err != nil {
		t.Fatal("reused for another central", stored, err)
	}
	status = http.StatusUnauthorized
	if stored, err := find(path, c.ExecutionUser, true); stored != nil || err != nil {
		t.Fatal("reused a refused credential", stored, err)
	}
	if err := finishInstall(path); err != nil {
		t.Fatal(err)
	}
	if loaded, err := config.Load(path); err != nil || loaded.Installing || loaded.Token != c.Token {
		t.Fatalf("%+v %v", loaded, err)
	}
}

func TestVerifyCentralNeedsThePinnedReleaseKey(t *testing.T) {
	envelope, key, _ := signedFixture(t, "1.0.0", []byte("binary"))
	_, otherKey, _ := signedFixture(t, "1.0.0", []byte("binary"))
	mux := http.NewServeMux()
	mux.HandleFunc("/downloads/manifest.json", func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "" {
			t.Error("a credential was sent")
		}
		w.Write(envelope)
	})
	server := httptest.NewServer(mux)
	defer server.Close()
	redirect := httptest.NewServer(http.RedirectHandler(server.URL+"/downloads/manifest.json", http.StatusFound))
	defer redirect.Close()
	if err := VerifyCentral(context.Background(), server.URL, key); err != nil {
		t.Fatal(err)
	}
	if err := VerifyCentral(context.Background(), server.URL, otherKey); err == nil {
		t.Fatal("accepted another key")
	}
	if err := VerifyCentral(context.Background(), redirect.URL, key); err == nil {
		t.Fatal("followed a redirect")
	}
}
