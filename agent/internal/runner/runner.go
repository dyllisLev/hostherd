package runner

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"hostherd/agent/internal/files"
	"hostherd/agent/internal/install"
	"hostherd/agent/internal/model"
	"hostherd/agent/internal/platform"
	"hostherd/agent/internal/spool"
	"hostherd/agent/internal/store"
)

type execution struct {
	record  model.Record
	proc    platform.Process
	input   io.WriteCloser
	pty     platform.PTY
	done    chan struct{}
	inputMu sync.Mutex
	stopped bool
	// exited closes when the shell or terminal process has ended and its PID may
	// be reused. ending, set by the first cancel, closes when its process group is
	// gone or has been killed.
	exited chan struct{}
	ending chan struct{}
}
type Runner struct {
	root, generation, version string
	mu                        sync.Mutex
	active                    map[string]*execution
	activeCount               atomic.Int64
	lock                      *os.File
	transfers                 *files.Transfers
	// unrecovered holds jobs of the preceding runner process whose interrupted
	// state could not be stored yet. Only New and the Serve ticker use it.
	unrecovered []string
	// launcher is the PID of the macOS app that started this runner, or 0.
	launcher int
}

func New(root, generation, version string) (*Runner, error) {
	if !filepath.IsAbs(root) {
		return nil, errors.New("state directory must be absolute")
	}
	if err := store.ValidateGeneration(generation); err != nil {
		return nil, err
	}
	if err := os.MkdirAll(filepath.Join(root, "jobs"), 0700); err != nil {
		return nil, err
	}
	dir := filepath.Dir(store.SocketPath(root, generation))
	if err := os.MkdirAll(dir, 0700); err != nil {
		return nil, err
	}
	if _, err := os.Lstat(store.RetiredPath(root, generation)); err == nil {
		return nil, fmt.Errorf("runner generation %s has been retired", generation)
	}
	lock, err := store.Lock(filepath.Join(dir, "runner.lock"), true)
	if err != nil {
		return nil, fmt.Errorf("runner already active or unavailable: %w", err)
	}
	r := &Runner{root: root, generation: generation, version: version, active: map[string]*execution{}, lock: lock}
	if parent := os.Getppid(); runtime.GOOS == "darwin" && parent != 1 {
		r.launcher = parent
	}
	// A new owner of this lock means the preceding runner is gone. Never restart
	// arbitrary commands on recovery; preserve their ID and explicit failure.
	// A single bad record or a full disk must not keep the whole runner down.
	if r.unrecovered, err = store.ListIDs(root); err != nil {
		store.Unlock(lock)
		return nil, err
	}
	r.recoverJobs(true)
	r.transfers, err = files.NewTransfers(root, generation)
	if err != nil {
		store.Unlock(lock)
		return nil, err
	}
	return r, nil
}

// recoverJobs marks the jobs of the preceding runner process interrupted and sets
// unreadable records aside. Items that fail for now stay queued for a retry.
func (r *Runner) recoverJobs(report bool) {
	remaining := r.unrecovered[:0]
	for _, id := range r.unrecovered {
		if err := r.recoverJob(id); err != nil {
			if report {
				log.Printf("recover job %s: %v; it will be retried", id, err)
			}
			remaining = append(remaining, id)
		}
	}
	r.unrecovered = remaining
}

func (r *Runner) recoverJob(id string) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.active[id] != nil {
		return nil // Started by this process after the failed attempt.
	}
	record, err := store.ReadRecord(r.root, id)
	if os.IsNotExist(err) {
		return nil
	}
	if errors.Is(err, store.ErrCorruptRecord) {
		if quarantineErr := store.QuarantineRecord(r.root, id); quarantineErr != nil {
			return errors.Join(err, quarantineErr)
		}
		log.Printf("job %s: %v; record set aside", id, err)
		return nil
	}
	if err != nil {
		return err
	}
	if record.Owner != r.generation || record.Job.Status != "running" {
		return nil
	}
	record.Job.Status = "interrupted"
	record.Job.Error = "runner stopped; process continuity cannot be guaranteed"
	record.Job.ErrorCode = "RUNNER_STOPPED"
	record.Job.EndedAt = time.Now().UTC().Format(time.RFC3339Nano)
	return store.WriteRecord(r.root, record)
}

// abandoned reports an idle runner whose launcher was killed. launchd starts
// both again, which succeeds once this one has released its lock. A runner with
// work stays until that is done.
func (r *Runner) abandoned() bool {
	return r.launcher != 0 && os.Getppid() != r.launcher && r.activeCount.Load() == 0 && r.transfers.Active() == 0
}

func (r *Runner) Serve(ctx context.Context) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	defer store.Unlock(r.lock)
	defer r.transfers.Close()
	go func() {
		ticker := time.NewTicker(time.Minute)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case now := <-ticker.C:
				r.recoverJobs(false)
				r.transfers.Prune(now)
				if r.abandoned() {
					log.Print("the app that started this runner is gone; ending")
					cancel()
				}
			}
		}
	}()
	socket := store.SocketPath(r.root, r.generation)
	if err := os.Remove(socket); err != nil && !os.IsNotExist(err) {
		return err
	}
	l, err := net.Listen("unix", socket)
	if err != nil {
		return err
	}
	defer os.Remove(socket)
	if err = platform.SecureSocket(socket); err != nil {
		l.Close()
		return err
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/health", func(w http.ResponseWriter, req *http.Request) {
		// Job persistence holds mu during fsync. Liveness must not wait for it.
		active := r.activeCount.Load() + r.transfers.Active()
		writeJSON(w, map[string]any{"ok": true, "protocol": model.Protocol, "version": r.version, "generation": r.generation, "active": active})
	})
	mux.HandleFunc("/rpc", func(w http.ResponseWriter, req *http.Request) {
		if req.Method != "POST" {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		var request model.Request
		if err := json.NewDecoder(http.MaxBytesReader(w, req.Body, 32<<20)).Decode(&request); err != nil {
			writeJSON(w, model.Response{Error: &model.RPCError{Code: "invalid_request", Message: err.Error()}})
			return
		}
		// Reading to the end lets the server notice a caller that went away.
		io.Copy(io.Discard, req.Body)
		result, err := r.Handle(req.Context(), request.Method, request.Params)
		response := model.Response{ID: request.ID, Result: result}
		if err != nil {
			response.Error = &model.RPCError{Code: "operation_failed", Message: err.Error()}
			var rpcErr *model.RPCError
			if errors.As(err, &rpcErr) {
				response.Error = rpcErr
			}
		}
		writeJSON(w, response)
	})
	server := &http.Server{Handler: mux, ReadHeaderTimeout: 5 * time.Second}
	go func() { <-ctx.Done(); server.Close() }()
	err = server.Serve(l)
	if errors.Is(err, http.ErrServerClosed) {
		return nil
	}
	return err
}
func writeJSON(w http.ResponseWriter, v any) {
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(v)
}

// accepted returns the job already stored under this ID, if any. The caller
// holds the job lock.
func (r *Runner) accepted(id, hash string) (model.Job, bool, error) {
	previous, err := store.ReadRecord(r.root, id)
	if err == nil {
		if previous.RequestHash != hash {
			return model.Job{}, false, &model.RPCError{Code: "id_conflict", Message: "job ID was already used with different inputs"}
		}
		return previous.Job, true, nil
	}
	if !os.IsNotExist(err) {
		return model.Job{}, false, err
	}
	if _, err = os.Stat(store.Tombstone(r.root, id)); err == nil {
		return model.Job{}, false, &model.RPCError{Code: "job_expired", Message: "job ID belongs to expired history and cannot be executed again"}
	} else if !os.IsNotExist(err) {
		return model.Job{}, false, err
	}
	return model.Job{}, false, nil
}

// workdirTimeout stays below the central server's 5-second start limit.
var workdirTimeout = 3 * time.Second

// workdirChecks bounds the checks that hang in the kernel on a dead mount.
var workdirChecks = make(chan struct{}, 64)

var checkWorkdir = func(path string) error {
	info, err := os.Stat(path)
	if err != nil {
		return err
	}
	if !info.IsDir() {
		return errors.New("the path is a file, not a directory")
	}
	return platform.CheckDirectory(path) // Permission to enter it as the runner account.
}

func validateWorkdir(ctx context.Context, path string) error {
	select {
	case workdirChecks <- struct{}{}:
	default:
		return invalidWorkingDirectory(path, "too many directory checks are waiting for an unresponsive file system")
	}
	done := make(chan error, 1)
	go func() {
		defer func() { <-workdirChecks }()
		done <- checkWorkdir(path)
	}()
	timer := time.NewTimer(workdirTimeout)
	defer timer.Stop()
	select {
	case err := <-done:
		if err != nil {
			return invalidWorkingDirectory(path, err.Error())
		}
		return nil
	case <-timer.C:
		return invalidWorkingDirectory(path, fmt.Sprintf("the file system did not respond within %s", workdirTimeout))
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (r *Runner) Start(p model.StartParams, kind string) (model.Job, error) {
	return r.start(context.Background(), p, kind)
}

func (r *Runner) start(ctx context.Context, p model.StartParams, kind string) (model.Job, error) {
	if err := store.ValidateID(p.ID); err != nil {
		return model.Job{}, err
	}
	if !filepath.IsAbs(p.Path) {
		return model.Job{}, invalidWorkingDirectory(p.Path, "use an absolute directory path")
	}
	if p.TimeoutMs < 0 {
		return model.Job{}, errors.New("timeoutMs must be nonnegative")
	}
	if kind == "job" && strings.TrimSpace(p.Cmd) == "" {
		return model.Job{}, errors.New("cmd must not be empty")
	}
	for key, value := range p.Env {
		if key == "" || strings.ContainsAny(key, "=\x00") || strings.ContainsRune(value, 0) {
			return model.Job{}, errors.New("invalid environment entry")
		}
	}
	if p.Cols == 0 {
		p.Cols = 120
	}
	if p.Rows == 0 {
		p.Rows = 30
	}
	hashInput, _ := json.Marshal(struct {
		Kind   string
		Params model.StartParams
	}{kind, p})
	digest := sha256.Sum256(hashInput)
	hash := hex.EncodeToString(digest[:])
	lock, err := store.Lock(filepath.Join(r.root, "jobs.lock"), false)
	if err != nil {
		return model.Job{}, err
	}
	job, found, err := r.accepted(p.ID, hash)
	store.Unlock(lock)
	if found || err != nil {
		return job, err
	}
	// Validate locally within this start RPC, after deduplication. Replaying an
	// accepted job must still work if its original working directory was removed.
	// The job lock is shared by all runners and the agent: never hold it here.
	if err = validateWorkdir(ctx, p.Path); err != nil {
		return model.Job{}, err
	}
	if lock, err = store.Lock(filepath.Join(r.root, "jobs.lock"), false); err != nil {
		return model.Job{}, err
	}
	defer store.Unlock(lock)
	// The same request may have been accepted during the check.
	if job, found, err = r.accepted(p.ID, hash); found || err != nil {
		return job, err
	}
	dir := store.JobDir(r.root, p.ID)
	if err = os.MkdirAll(dir, 0700); err != nil {
		return model.Job{}, err
	}
	record := model.Record{Owner: r.generation, RequestHash: hash, Job: model.Job{ID: p.ID, Kind: kind, Path: p.Path, Cmd: p.Cmd, Status: "running", StartedAt: time.Now().UTC().Format(time.RFC3339Nano), RunnerVersion: r.version}}
	if kind == "terminal" {
		record.Job.Cmd = platform.LoginShell()
		record.Job.Cols = p.Cols
		record.Job.Rows = p.Rows
	}
	if err = store.WriteRecord(r.root, record); err != nil {
		return model.Job{}, err
	}
	writer, err := spool.NewWriter(dir)
	if err != nil {
		return r.failStart(record, &model.RPCError{Code: "OUTPUT_STORAGE", Message: err.Error()})
	}
	cmd := platform.Command(p, kind == "terminal")
	e := &execution{record: record, done: make(chan struct{}), exited: make(chan struct{})}
	var output io.ReadCloser
	if kind == "terminal" {
		err = platform.StartWithoutProtection(func() (err error) {
			e.pty, e.proc, err = platform.StartPTY(cmd, p.Cols, p.Rows)
			return err
		})
		if err != nil {
			writer.Close()
			return r.failStart(record, err)
		}
		e.input = e.pty
		output = e.pty
	} else {
		inputRead, inputWrite, pipeErr := os.Pipe()
		if pipeErr != nil {
			writer.Close()
			return r.failStart(record, pipeErr)
		}
		outputRead, outputWrite, pipeErr := os.Pipe()
		if pipeErr != nil {
			inputRead.Close()
			inputWrite.Close()
			writer.Close()
			return r.failStart(record, pipeErr)
		}
		cmd.Stdin = inputRead
		cmd.Stdout = outputWrite
		cmd.Stderr = outputWrite
		err = platform.StartWithoutProtection(cmd.Start)
		inputRead.Close()
		outputWrite.Close()
		if err != nil {
			inputWrite.Close()
			outputRead.Close()
			writer.Close()
			return r.failStart(record, err)
		}
		e.input = inputWrite
		output = outputRead
		e.proc = platform.Started(cmd)
	}
	e.record.Job.PID = e.proc.Pid()
	r.mu.Lock()
	r.active[p.ID] = e
	r.activeCount.Add(1)
	err = store.WriteRecord(r.root, e.record)
	job = e.record.Job
	r.mu.Unlock()
	if err != nil {
		r.storageFault(e, err)
	}
	captured := make(chan struct{})
	go func() {
		defer close(captured)
		if errors.Is(r.capture(e, output, writer), os.ErrDeadlineExceeded) {
			// Children left running still hold the output. Keep draining so
			// their writes do not fail; it is no longer recorded. A separate
			// process does it, because this runner may be retired after an
			// update while such a daemon keeps running.
			if platform.DrainDetached(output) == nil {
				output.Close()
			} else {
				output.(deadliner).SetReadDeadline(time.Time{})
				go func() { io.Copy(io.Discard, output); output.Close() }()
			}
		} else {
			output.Close()
		}
		if err := writer.Close(); err != nil {
			r.storageFault(e, err)
		}
	}()
	go r.wait(e, output, captured)
	if p.TimeoutMs > 0 {
		go func() {
			timer := time.NewTimer(time.Duration(p.TimeoutMs) * time.Millisecond)
			defer timer.Stop()
			select {
			case <-timer.C:
				r.Cancel(p.ID)
			case <-e.exited:
				// It ended in time; what it left in the background stays.
			}
		}()
	}
	return job, nil
}
func invalidWorkingDirectory(path, reason string) error {
	return &model.RPCError{Code: "INVALID_WORKDIR", Message: fmt.Sprintf("Invalid working directory path=%q: %s. Set path to an existing, accessible directory on the target server (for example / or /tmp), not a shell executable. The command was not started.", path, reason)}
}
func (r *Runner) failStart(record model.Record, cause error) (model.Job, error) {
	record.Job.Status = "failed"
	record.Job.Error = cause.Error()
	record.Job.ErrorCode = "START_FAILED"
	var rpcErr *model.RPCError
	if errors.As(cause, &rpcErr) {
		record.Job.ErrorCode = rpcErr.Code
	}
	record.Job.EndedAt = time.Now().UTC().Format(time.RFC3339Nano)
	exit := 127
	record.Job.ExitCode = &exit
	if err := store.WriteRecord(r.root, record); err != nil {
		return model.Job{}, err
	}
	return record.Job, nil
}

// capture returns the read error that ended it.
func (r *Runner) capture(e *execution, output io.Reader, writer *spool.Writer) error {
	b := make([]byte, model.ChunkSize)
	for {
		n, readErr := output.Read(b)
		pending := b[:n]
		for len(pending) > 0 {
			written, err := writer.Write(pending)
			pending = pending[written:]
			if err != nil {
				r.storageFault(e, err)
				time.Sleep(time.Second)
			}
		}
		if readErr != nil {
			if !errors.Is(readErr, io.EOF) && !errors.Is(readErr, syscall.EIO) && !errors.Is(readErr, os.ErrClosed) && !errors.Is(readErr, os.ErrDeadlineExceeded) {
				r.storageFault(e, readErr)
			}
			return readErr
		}
	}
}
func (r *Runner) storageFault(e *execution, err error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	e.record.Job.Error = "output storage/runtime fault: " + err.Error()
	e.record.Job.ErrorCode = "OUTPUT_STORAGE"
	store.WriteRecord(r.root, e.record)
}

type deadliner interface{ SetReadDeadline(time.Time) error }

// outputGrace is how long output may stay open after the process exits, for
// example held by a background child that inherited it.
const outputGrace = 2 * time.Second

// lockEnded locks r.mu once no cancellation of e is still in progress.
func (r *Runner) lockEnded(e *execution) {
	r.mu.Lock()
	for e.ending != nil {
		ending := e.ending
		e.ending = nil // Set only once, by the first cancel.
		r.mu.Unlock()
		<-ending
		r.mu.Lock()
	}
}

// terminateGrace is how long a cancelled job may take to end by itself.
var terminateGrace = 3 * time.Second

func (r *Runner) wait(e *execution, output io.Closer, captured <-chan struct{}) {
	err := e.proc.Wait()
	close(e.exited)
	r.lockEnded(e) // Keep recording while a cancelled job's processes end.
	r.mu.Unlock()
	select {
	case <-captured:
	case <-time.After(outputGrace):
		// Record what is already buffered, then finish the job.
		if d, ok := output.(deadliner); !ok || d.SetReadDeadline(time.Now().Add(200*time.Millisecond)) != nil {
			output.Close()
		}
		<-captured
	}
	e.inputMu.Lock()
	if e.input != nil {
		e.input.Close()
		e.input = nil
	}
	e.inputMu.Unlock()
	// A cancelled job is over only when its remaining processes are.
	r.lockEnded(e)
	defer r.mu.Unlock()
	job := &e.record.Job
	job.EndedAt = time.Now().UTC().Format(time.RFC3339Nano)
	code := 0
	job.Status = "completed"
	if err != nil {
		job.Status = "failed"
		var exited interface{ ExitCode() int }
		if errors.As(err, &exited) {
			code = exited.ExitCode()
			job.Signal = platform.ExitSignal(err)
		} else {
			code = -1
			job.Error = err.Error()
		}
	}
	if e.stopped {
		job.Status = "interrupted"
	}
	job.ExitCode = &code
	if err = store.WriteRecord(r.root, e.record); err != nil {
		fmt.Fprintf(os.Stderr, "persist completion %s: %v\n", job.ID, err)
	}
	delete(r.active, job.ID)
	r.activeCount.Add(-1)
	close(e.done)
}
func (r *Runner) getActive(id string) (*execution, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	e := r.active[id]
	if e == nil {
		return nil, errors.New("job is not active in this runner")
	}
	return e, nil
}
func (r *Runner) Input(id, data string, eof bool) error {
	e, err := r.getActive(id)
	if err != nil {
		return err
	}
	e.inputMu.Lock()
	defer e.inputMu.Unlock()
	if e.input == nil {
		return errors.New("stdin is closed")
	}
	if data != "" {
		if _, err = io.WriteString(e.input, data); err != nil {
			return err
		}
	}
	if eof {
		if e.pty != nil {
			return errors.New("terminal EOF is sent as a control character")
		}
		err = e.input.Close()
		e.input = nil
		return err
	}
	return nil
}
func (r *Runner) Cancel(id string) error {
	e, err := r.getActive(id)
	if err != nil {
		if record, readErr := store.ReadRecord(r.root, id); readErr == nil && record.Job.Status != "running" {
			return nil
		}
		return err
	}
	group := platform.Group{PID: e.record.Job.PID, Exited: e.exited}
	r.mu.Lock()
	if e.stopped {
		r.mu.Unlock()
		return nil // Already ending; the first cancel escalates.
	}
	e.stopped = true
	ending := make(chan struct{})
	e.ending = ending
	r.mu.Unlock()
	err = group.Terminate(false)
	go func() {
		defer close(ending)
		if !group.WaitGone(terminateGrace) {
			group.Terminate(true)
			group.WaitGone(time.Second)
		}
	}()
	return err
}
func (r *Runner) Resize(id string, cols, rows uint16) error {
	if cols == 0 || rows == 0 {
		return errors.New("terminal dimensions must be positive")
	}
	e, err := r.getActive(id)
	if err != nil {
		return err
	}
	if e.pty == nil {
		return errors.New("job is not a terminal")
	}
	if err = e.pty.Resize(cols, rows); err != nil {
		return err
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	e.record.Job.Cols = cols
	e.record.Job.Rows = rows
	return store.WriteRecord(r.root, e.record)
}
func (r *Runner) Handle(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	if strings.HasPrefix(method, "file.transfer.") {
		return r.transfers.Handle(method, raw)
	}
	if strings.HasPrefix(method, "file.") {
		return files.Handle(ctx, method, raw)
	}
	if method == "job.list" {
		records, err := store.List(r.root)
		if err != nil {
			return nil, err
		}
		jobs := make([]model.Job, 0, len(records))
		for _, record := range records {
			jobs = append(jobs, record.Job)
		}
		return jobs, nil
	}
	if method == "runner.register" {
		// Windows updater, user account: register the next generation's task
		// as this account, which SYSTEM is not allowed to do.
		var p struct {
			Generation string `json:"generation"`
		}
		if err := json.Unmarshal(raw, &p); err != nil {
			return nil, err
		}
		ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
		defer cancel()
		if err := install.RegisterOwnRunner(ctx, r.root, p.Generation); err != nil {
			return nil, err
		}
		return map[string]bool{"ok": true}, nil
	}
	if method == "job.start" || method == "terminal.create" {
		var p model.StartParams
		if err := json.Unmarshal(raw, &p); err != nil {
			return nil, err
		}
		kind := "job"
		if method == "terminal.create" {
			kind = "terminal"
		}
		return r.start(ctx, p, kind)
	}
	var p struct {
		ID   string `json:"id"`
		Data string `json:"data"`
		EOF  bool   `json:"eof"`
		Cols uint16 `json:"cols"`
		Rows uint16 `json:"rows"`
	}
	if err := json.Unmarshal(raw, &p); err != nil {
		return nil, err
	}
	if err := store.ValidateID(p.ID); err != nil {
		return nil, err
	}
	var err error
	switch method {
	case "job.status":
		record, err := store.ReadRecord(r.root, p.ID)
		return record.Job, err
	case "job.input", "terminal.input":
		err = r.Input(p.ID, p.Data, p.EOF)
	case "job.cancel", "terminal.close":
		err = r.Cancel(p.ID)
	case "terminal.resize":
		err = r.Resize(p.ID, p.Cols, p.Rows)
	default:
		return nil, &model.RPCError{Code: "unknown_method", Message: "unknown runner method"}
	}
	return map[string]bool{"ok": true}, err
}
