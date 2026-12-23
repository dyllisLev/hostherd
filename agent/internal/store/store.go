package store

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"time"

	"hostherd/agent/internal/model"
)

var validID = regexp.MustCompile(`^[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12}$`)
var validGeneration = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$`)

func ValidateID(id string) error {
	if !validID.MatchString(id) {
		return fmt.Errorf("invalid job ID: UUID required")
	}
	return nil
}
func ValidateGeneration(g string) error {
	if !validGeneration.MatchString(g) {
		return fmt.Errorf("invalid runner generation")
	}
	return nil
}
func JobDir(root, id string) string { return filepath.Join(root, "jobs", id) }
func SocketPath(root, generation string) string {
	return filepath.Join(root, "runners", generation, "runner.sock")
}

// RetiredPath exists once a runner generation was removed on purpose, so that a
// start still under way does not bring it back.
func RetiredPath(root, generation string) string {
	return filepath.Join(root, "runners", generation, "retired")
}

func AtomicJSON(path string, value any) error {
	b, err := json.Marshal(value)
	if err != nil {
		return err
	}
	return AtomicWrite(path, b, 0600)
}
func AtomicWrite(path string, b []byte, mode os.FileMode) error {
	f, err := os.CreateTemp(filepath.Dir(path), ".write-*")
	if err != nil {
		return err
	}
	tmp := f.Name()
	defer os.Remove(tmp)
	if err = f.Chmod(mode); err == nil {
		_, err = f.Write(b)
	}
	if err == nil {
		err = f.Sync()
	}
	closeErr := f.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	if err = ReplaceFile(tmp, path); err != nil {
		return err
	}
	return SyncDir(filepath.Dir(path))
}

// beforeRegularStat runs after open and before the single-link check.
// Tests replace the file in that window. Empty in production.
var beforeRegularStat = func() {}

// OpenRegular opens an existing regular file of the runtime state. It refuses
// hard links: the execution account owns the state directory, and a link to a
// file it cannot read would otherwise be read by the root agent.
// Renaming a new file over path unlinks the inode already opened, so fstat
// can see nlink 0 for a file that was valid. That check is retried; a link
// or non-regular file that is still there after the retries is rejected.
func OpenRegular(path string) (*os.File, error) {
	const attempts = 3
	var last error
	for attempt := 0; attempt < attempts; attempt++ {
		if attempt > 0 {
			time.Sleep(2 * time.Millisecond)
		}
		f, err := os.OpenFile(path, readFlags, 0)
		if err != nil {
			return nil, err
		}
		beforeRegularStat()
		info, statErr := f.Stat()
		if statErr == nil && info.Mode().IsRegular() && singleLink(info) {
			return f, nil
		}
		f.Close()
		if statErr != nil {
			return nil, statErr
		}
		last = fmt.Errorf("%s is not a regular file with a single link", path)
	}
	return nil, last
}
func ReadRegular(path string) ([]byte, error) {
	f, err := OpenRegular(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	return io.ReadAll(f)
}

// CheckDir rejects a state directory replaced by a symlink or another file.
func CheckDir(dir string) error {
	info, err := os.Lstat(dir)
	if err == nil && !info.IsDir() {
		err = fmt.Errorf("%s is not a directory", dir)
	}
	return err
}

// ErrCorruptRecord marks a record whose content can never be read again, unlike
// a temporary I/O or permission failure.
var ErrCorruptRecord = errors.New("unreadable job record")

func ReadRecord(root, id string) (model.Record, error) {
	var r model.Record
	if err := ValidateID(id); err != nil {
		return r, err
	}
	if err := CheckDir(JobDir(root, id)); err != nil {
		return r, err
	}
	b, err := ReadRegular(filepath.Join(JobDir(root, id), "meta.json"))
	if err != nil {
		return r, err
	}
	if err = json.Unmarshal(b, &r); err != nil {
		return r, fmt.Errorf("%w: %v", ErrCorruptRecord, err)
	}
	if r.Job.ID != id {
		return r, fmt.Errorf("%w: job metadata identity mismatch", ErrCorruptRecord)
	}
	if err = ValidateGeneration(r.Owner); err != nil {
		return r, fmt.Errorf("%w: %v", ErrCorruptRecord, err)
	}
	return r, nil
}

const quarantinedRecord = "meta.json.corrupt"

func Tombstone(root, id string) string { return filepath.Join(root, "tombstones", id+".json") }

// QuarantineRecord sets an unreadable record aside so it no longer affects the
// other jobs. The tombstone comes first: the job ID must never run again. The
// job directory stays, because a runner may still write its output and state.
func QuarantineRecord(root, id string) error {
	if err := ValidateID(id); err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Join(root, "tombstones"), 0755); err != nil {
		return err
	}
	b, _ := json.Marshal(map[string]string{"id": id, "corruptAt": time.Now().UTC().Format(time.RFC3339Nano)})
	if err := AtomicWrite(Tombstone(root, id), b, 0644); err != nil {
		return err
	}
	dir := JobDir(root, id)
	if err := ReplaceFile(filepath.Join(dir, "meta.json"), filepath.Join(dir, quarantinedRecord)); err != nil {
		return err
	}
	return SyncDir(dir)
}

// Quarantined reports whether the job's record was set aside as unreadable.
func Quarantined(root, id string) bool {
	_, err := os.Lstat(filepath.Join(JobDir(root, id), quarantinedRecord))
	return err == nil
}
func WriteRecord(root string, r model.Record) error {
	if err := ValidateID(r.Job.ID); err != nil {
		return err
	}
	return AtomicJSON(filepath.Join(JobDir(root, r.Job.ID), "meta.json"), r)
}

// ListIDs returns job directory names without reading their records.
func ListIDs(root string) ([]string, error) {
	entries, err := os.ReadDir(filepath.Join(root, "jobs"))
	if os.IsNotExist(err) {
		return []string{}, nil
	}
	if err != nil {
		return nil, err
	}
	ids := make([]string, 0, len(entries))
	for _, entry := range entries {
		if entry.IsDir() && ValidateID(entry.Name()) == nil {
			ids = append(ids, entry.Name())
		}
	}
	return ids, nil
}

// List returns every readable record. One unreadable record must not hide the
// others, so it is left out; runner startup logs and quarantines such records.
func List(root string) ([]model.Record, error) {
	ids, err := ListIDs(root)
	if err != nil {
		return nil, err
	}
	result := make([]model.Record, 0, len(ids))
	for _, id := range ids {
		r, err := ReadRecord(root, id)
		if err != nil {
			continue
		}
		result = append(result, r)
	}
	return result, nil
}
