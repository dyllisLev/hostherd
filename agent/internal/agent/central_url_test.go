//go:build linux || darwin

package agent

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"hostherd/agent/internal/config"
	"hostherd/agent/internal/model"
	"hostherd/agent/internal/store"
)

// addressCentral accepts connections, announces a URL and drops the first
// connection after a moment so that the agent has to choose an address again.
type addressCentral struct {
	mu       sync.Mutex
	announce string
	manifest []byte
	welcomes int
	tokens   int
	refuse   bool
}

func (a *addressCentral) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	a.mu.Lock()
	if r.Header.Get("Authorization") != "" {
		a.tokens++
	}
	manifest, refuse, announce := a.manifest, a.refuse, a.announce
	a.mu.Unlock()
	if r.URL.Path == "/downloads/manifest.json" && manifest != nil {
		w.Write(manifest)
		return
	}
	if r.URL.Path != "/agent" || refuse {
		http.NotFound(w, r)
		return
	}
	ws, err := (&websocket.Upgrader{}).Upgrade(w, r, nil)
	if err != nil {
		return
	}
	defer ws.Close()
	var hello map[string]any
	if ws.ReadJSON(&hello) != nil {
		return
	}
	a.mu.Lock()
	a.welcomes++
	first := a.welcomes == 1
	a.mu.Unlock()
	if ws.WriteJSON(map[string]any{"type": "welcome", "cursors": map[string]int64{}, "publicUrl": announce}) != nil {
		return
	}
	if first {
		time.Sleep(200 * time.Millisecond)
		return
	}
	for {
		if _, _, err := ws.ReadMessage(); err != nil {
			return
		}
	}
}

func (a *addressCentral) counts() (welcomes, tokens int) {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.welcomes, a.tokens
}

func eventually(t *testing.T, what string, check func() bool) {
	t.Helper()
	for deadline := time.Now().Add(15 * time.Second); !check(); time.Sleep(20 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("timed out: " + what)
		}
	}
}

func signedManifest(t *testing.T) ([]byte, string) {
	t.Helper()
	public, private, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	der, err := x509.MarshalPKIXPublicKey(public)
	if err != nil {
		t.Fatal(err)
	}
	artifact := map[string]string{"url": "https://central.example/downloads/hostherd-linux-amd64", "sha256": strings.Repeat("0", 64)}
	payload, _ := json.Marshal(map[string]any{"version": "1.0.0", "protocol": 1, "artifacts": map[string]any{"linux-amd64": artifact, "linux-arm64": artifact}})
	envelope, _ := json.Marshal(map[string]string{"payload": base64.StdEncoding.EncodeToString(payload), "signature": base64.StdEncoding.EncodeToString(ed25519.Sign(private, payload))})
	return envelope, string(pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: der}))
}

func startAgent(t *testing.T, url, publicKey string) (config.Config, string) {
	t.Helper()
	root := filepath.Join(shortTemp(t), "runtime")
	t.Cleanup(testRuntime(t, root, "1.0.0"))
	c := config.Config{URL: url, Token: "secret", ExecutionUser: "root", StateDir: root, Generation: "1.0.0", Version: "1.0.0", PublicKey: publicKey}
	path := filepath.Join(filepath.Dir(root), "config.json")
	if err := config.Save(path, c); err != nil {
		t.Fatal(err)
	}
	runAgent(t, path)
	return c, path
}

func runAgent(t *testing.T, path string) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- Run(ctx, path, "1.0.0") }()
	t.Cleanup(func() { cancel(); <-done })
}

func TestUnprovenCentralURLIsNotAdopted(t *testing.T) {
	manifest, key := signedManifest(t)
	unrelated := &addressCentral{}
	unrelatedServer := httptest.NewServer(unrelated)
	defer unrelatedServer.Close()
	current := &addressCentral{announce: unrelatedServer.URL, manifest: manifest}
	currentServer := httptest.NewServer(current)
	defer currentServer.Close()
	_, path := startAgent(t, currentServer.URL, key)
	eventually(t, "reconnect to the current address", func() bool { n, _ := current.counts(); return n >= 2 })
	stored, err := config.Load(path)
	if err != nil || stored.URL != currentServer.URL || stored.PendingURL != unrelatedServer.URL {
		t.Fatalf("%+v %v", stored, err)
	}
	if _, tokens := unrelated.counts(); tokens != 0 {
		t.Fatal("the agent token reached an address without the signed release")
	}
}

func TestProvenCentralURLReplacesTheCurrentOne(t *testing.T) {
	manifest, key := signedManifest(t)
	moved := &addressCentral{manifest: manifest, welcomes: 1}
	movedServer := httptest.NewServer(moved)
	defer movedServer.Close()
	moved.announce = movedServer.URL
	current := &addressCentral{announce: movedServer.URL}
	currentServer := httptest.NewServer(current)
	defer currentServer.Close()
	_, path := startAgent(t, currentServer.URL, key)
	eventually(t, "new address stored", func() bool {
		stored, err := config.Load(path)
		return err == nil && stored.URL == movedServer.URL && stored.PendingURL == ""
	})
}

// The proven address stops working while the candidate is refused at first, as
// after a restart in the middle of a move. Both must be tried in turn.
func TestAddressesAlternateWhileNeitherAnswers(t *testing.T) {
	c := config.Config{URL: "https://current.example", PendingURL: "https://next.example"}
	var choice addressChoice
	now := time.Now()
	var order []bool
	for range 4 {
		candidate := choice.useCandidate(c, now)
		order = append(order, candidate)
		choice.result(candidate, false, now)
	}
	if !order[0] || order[1] || !order[2] || order[3] {
		t.Fatal(order)
	}
	// While the proven address works, a refused candidate is left alone for a time.
	choice.result(false, true, now)
	if choice.useCandidate(c, now.Add(time.Minute)) || !choice.useCandidate(c, now.Add(candidateRetry)) {
		t.Fatal("candidate retry interval")
	}
	if c.PendingURL = ""; choice.useCandidate(c, now.Add(time.Hour)) {
		t.Fatal("no candidate stored")
	}
}

func TestAgentConnectsWithoutReadyMarker(t *testing.T) {
	central := &addressCentral{welcomes: 1}
	server := httptest.NewServer(central)
	defer server.Close()
	root := filepath.Join(shortTemp(t), "runtime")
	t.Cleanup(testRuntime(t, root, "1.0.0"))
	marker := filepath.Join(filepath.Dir(root), "agent-ready.json")
	// Neither removable nor replaceable by a file.
	if err := os.MkdirAll(filepath.Join(marker, "child"), 0700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(filepath.Dir(root), "config.json")
	if err := config.Save(path, config.Config{URL: server.URL, Token: "secret", StateDir: root, Generation: "1.0.0"}); err != nil {
		t.Fatal(err)
	}
	runAgent(t, path)
	eventually(t, "connection without a marker", func() bool { n, _ := central.counts(); return n >= 2 })
	if err := os.RemoveAll(marker); err != nil {
		t.Fatal(err)
	}
	eventually(t, "marker written later", func() bool {
		b, err := os.ReadFile(marker)
		return err == nil && strings.Contains(string(b), `"generation":"1.0.0"`)
	})
}

func TestAgentConnectsWithoutRunnerButIsNotReady(t *testing.T) {
	previous := runnerWait
	runnerWait = 300 * time.Millisecond
	t.Cleanup(func() { runnerWait = previous })
	central := &addressCentral{welcomes: 1}
	server := httptest.NewServer(central)
	defer server.Close()
	root := filepath.Join(shortTemp(t), "runtime")
	path := filepath.Join(filepath.Dir(root), "config.json")
	if err := config.Save(path, config.Config{URL: server.URL, Token: "secret", StateDir: root, Generation: "1.0.0"}); err != nil {
		t.Fatal(err)
	}
	runAgent(t, path)
	eventually(t, "connection without a runner", func() bool { n, _ := central.counts(); return n >= 2 })
	if _, err := os.Stat(filepath.Join(filepath.Dir(root), "agent-ready.json")); !os.IsNotExist(err) {
		t.Fatal("reported ready without a runner", err)
	}
}

func TestUnchangedJobDirectoryIsNotListedAgain(t *testing.T) {
	root := t.TempDir()
	add := func(id string) {
		if err := os.MkdirAll(store.JobDir(root, id), 0700); err != nil {
			t.Fatal(err)
		}
		if err := store.WriteRecord(root, model.Record{Job: model.Job{ID: id, Kind: "job", Status: "running"}, Owner: "1.0.0"}); err != nil {
			t.Fatal(err)
		}
	}
	first, second := "77777777-7777-4777-8777-777777777791", "77777777-7777-4777-8777-777777777792"
	add(first)
	old := time.Now().Add(-time.Minute)
	if err := os.Chtimes(filepath.Join(root, "jobs"), old, old); err != nil {
		t.Fatal(err)
	}
	c := &connection{c: config.Config{StateDir: root}, settled: map[string]bool{}}
	open := func(want int) time.Time {
		t.Helper()
		ids, err := c.openJobs()
		if err != nil || len(ids) != want {
			t.Fatal(ids, err)
		}
		return c.listedAt
	}
	listed := open(1)
	if !open(1).Equal(listed) {
		t.Fatal("listed an unchanged directory")
	}
	add(second)
	if open(2).Equal(listed) {
		t.Fatal("missed a new job")
	}
	c.settled[first] = true
	if ids, err := c.openJobs(); err != nil || len(ids) != 1 || ids[0] != second {
		t.Fatal(ids, err)
	}
}
