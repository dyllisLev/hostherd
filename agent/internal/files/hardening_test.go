//go:build linux || darwin

package files

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"hostherd/agent/internal/model"
)

func errorCode(err error) string {
	var rpcErr *model.RPCError
	if errors.As(err, &rpcErr) {
		return rpcErr.Code
	}
	return ""
}

func TestEditRefusesFilesTooLargeForMemory(t *testing.T) {
	path := filepath.Join(t.TempDir(), "large")
	writeFixture(t, path, []byte("needle"), 0600)
	if err := os.Truncate(path, maxEditBytes+1); err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(map[string]string{"path": path, "oldText": "needle", "newText": "x"})
	if _, err := Handle(context.Background(), "file.edit", raw); errorCode(err) != "FILE_TOO_LARGE" {
		t.Fatal(err)
	}
	if info, err := os.Stat(path); err != nil || info.Size() != maxEditBytes+1 {
		t.Fatal("refused edit changed the file", err)
	}
	if err := os.Truncate(path, maxEditBytes); err != nil {
		t.Fatal(err)
	}
	call(t, "file.edit", map[string]string{"path": path, "oldText": "needle", "newText": "x"})
}

func TestListSkipsEntriesRemovedMeanwhile(t *testing.T) {
	dir := t.TempDir()
	for _, name := range []string{"kept", "removed"} {
		writeFixture(t, filepath.Join(dir, name), nil, 0600)
	}
	afterReadDir = func() { os.Remove(filepath.Join(dir, "removed")) }
	defer func() { afterReadDir = func() {} }()
	entries := call(t, "file.list", map[string]string{"path": dir}).(ListResult).Entries
	if len(entries) != 1 || entries[0].Name != "kept" {
		t.Fatalf("%+v", entries)
	}
}

func TestSearchStopsWhenCancelledOrOverTime(t *testing.T) {
	dir := t.TempDir()
	writeFixture(t, filepath.Join(dir, "file"), []byte("needle\n"), 0600)
	raw, _ := json.Marshal(map[string]string{"path": dir, "query": "needle"})
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := Handle(ctx, "file.search", raw); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	previous := searchTimeout
	searchTimeout = time.Nanosecond
	defer func() { searchTimeout = previous }()
	if _, err := Handle(context.Background(), "file.search", raw); errorCode(err) != "SEARCH_TIMEOUT" {
		t.Fatal(err)
	}
}

func TestUploadTemporaryFileIsPrivateUntilCommit(t *testing.T) {
	m, root := transferManager(t)
	private := filepath.Join(root, "private")
	writeFixture(t, private, []byte("old"), 0640)
	reference := filepath.Join(root, "reference")
	if f, err := os.OpenFile(reference, os.O_CREATE|os.O_WRONLY, 0666); err != nil {
		t.Fatal(err)
	} else {
		f.Close()
	}
	ordinary, err := os.Stat(reference)
	if err != nil {
		t.Fatal(err)
	}
	for n, tc := range []struct {
		path string
		want os.FileMode
	}{{private, 0640}, {filepath.Join(root, "new"), ordinary.Mode().Perm()}} {
		id := []string{"c401c370-03e5-4f2c-96be-012345678930", "c401c370-03e5-4f2c-96be-012345678931"}[n]
		transferCall(t, m, "open", map[string]any{"id": id, "direction": "upload", "path": tc.path, "overwrite": n == 0})
		transferCall(t, m, "write", map[string]any{"id": id, "offset": 0, "data": base64.StdEncoding.EncodeToString([]byte("hello"))})
		temporary := m.sessions[id].temporary
		if info, err := os.Stat(temporary); err != nil || info.Mode().Perm() != 0600 {
			t.Fatalf("temporary upload: %v %v", info.Mode(), err)
		}
		transferCall(t, m, "commit", map[string]any{"id": id, "size": 5, "sha256": "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"})
		if info, err := os.Stat(tc.path); err != nil || info.Mode().Perm() != tc.want {
			t.Fatalf("%s: mode %v, want %v (%v)", tc.path, info.Mode(), tc.want, err)
		}
	}
	if left, _ := filepath.Glob(filepath.Join(root, ".hostherd-upload-*")); len(left) != 0 {
		t.Fatal("temporary files left", left)
	}
}

func TestTransferCleanupProblemsDoNotStopTheRunner(t *testing.T) {
	root := t.TempDir()
	markers := filepath.Join(root, "file-transfers", "1.0.0")
	if err := os.MkdirAll(markers, 0700); err != nil {
		t.Fatal(err)
	}
	record := func(id, temporary string) {
		b, _ := json.Marshal(map[string]string{"Temporary": temporary})
		writeFixture(t, filepath.Join(markers, id+".json"), b, 0600)
	}
	ids := []string{"c401c370-03e5-4f2c-96be-012345678940", "c401c370-03e5-4f2c-96be-012345678941", "c401c370-03e5-4f2c-96be-012345678942"}
	writeFixture(t, filepath.Join(markers, ids[0]+".json"), []byte("\x00\x00"), 0600)
	// A non-empty directory cannot be removed, like a file on a read-only mount.
	stuck := filepath.Join(root, ".hostherd-upload-"+ids[1]+"-stuck")
	if err := os.MkdirAll(filepath.Join(stuck, "child"), 0700); err != nil {
		t.Fatal(err)
	}
	record(ids[1], stuck)
	removable := filepath.Join(root, ".hostherd-upload-"+ids[2]+"-ok")
	writeFixture(t, removable, []byte("partial"), 0600)
	record(ids[2], removable)
	m, err := NewTransfers(root, "1.0.0")
	if err != nil {
		t.Fatal(err)
	}
	defer m.Close()
	if _, err = os.Stat(removable); !os.IsNotExist(err) {
		t.Fatal("removable upload kept", err)
	}
	if _, err = os.Stat(filepath.Join(markers, ids[0]+".json.corrupt")); err != nil {
		t.Fatal("invalid record not set aside", err)
	}
	if err = os.Remove(filepath.Join(stuck, "child")); err != nil {
		t.Fatal(err)
	}
	m.Prune(time.Now())
	left, _ := os.ReadDir(markers)
	if _, err = os.Stat(stuck); !os.IsNotExist(err) || len(left) != 1 || !strings.HasSuffix(left[0].Name(), ".corrupt") {
		t.Fatal("cleanup was not retried", err, left)
	}
}
