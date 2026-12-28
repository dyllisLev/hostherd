package agent

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gorilla/websocket"
	"hostherd/agent/internal/config"
	"hostherd/agent/internal/install"
	"hostherd/agent/internal/ipc"
	"hostherd/agent/internal/metrics"
	"hostherd/agent/internal/model"
	"hostherd/agent/internal/platform"
	"hostherd/agent/internal/spool"
	"hostherd/agent/internal/store"
)

func Run(ctx context.Context, configPath, version string) error {
	c, err := config.Load(configPath)
	if err != nil {
		return err
	}
	if err = install.EnterApp(c); err != nil {
		log.Printf("run as app: %v", err)
	}
	marker := filepath.Join(filepath.Dir(c.StateDir), "agent-ready.json")
	// A leftover marker names another process, so it confirms nothing.
	if err = os.Remove(marker); err != nil && !os.IsNotExist(err) {
		log.Printf("remove old ready marker: %v", err)
	}
	readyCtx, stopReady := context.WithCancel(ctx)
	runnerReady := make(chan struct{})
	readyDone := make(chan struct{})
	go func() {
		defer close(readyDone)
		confirmReady(readyCtx, c, marker, version, runnerReady)
	}()
	defer func() {
		stopReady()
		<-readyDone
		os.Remove(marker)
	}()
	// Connect even without a runner or a marker: a reachable server can report
	// the problem and be updated. An update still fails and rolls back then,
	// because the updater waits for the marker itself.
	select {
	case <-runnerReady:
	case <-ctx.Done():
		return nil
	case <-time.After(runnerWait):
		log.Printf("runner %s is not ready; connecting without it", c.Generation)
	}
	if c.InstallDir != "" {
		// Before the first connection, so no job starts meanwhile.
		protectCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
		if err = install.ProtectRunners(protectCtx, c); err != nil {
			log.Printf("runner memory protection: %v", err)
		}
		cancel()
		if err = install.BundleRunner(ctx, c); err != nil {
			log.Printf("runner app bundle: %v", err)
		}
	}
	go maintenance(ctx, c)
	delay := time.Second
	var addresses addressChoice
	for ctx.Err() == nil {
		started := time.Now()
		welcomed := false
		candidate := addresses.useCandidate(c, started)
		if candidate {
			target := c
			target.URL = c.PendingURL
			if err = install.VerifyCentral(ctx, target.URL, c.PublicKey); err == nil {
				err = connectTo(ctx, target, configPath, version, func() {
					welcomed = true
					confirmURL(configPath, c.URL, target.URL)
				})
			}
		} else {
			err = connectTo(ctx, c, configPath, version, func() { welcomed = true })
		}
		if ctx.Err() != nil {
			return nil
		}
		addresses.result(candidate, welcomed, time.Now())
		if err != nil {
			log.Printf("central connection unavailable: %v", err)
		}
		if candidate && !welcomed {
			log.Printf("new central URL %s is not confirmed; staying with %s", c.PendingURL, c.URL)
			continue // The proven address is next, without a delay.
		}
		// A welcome may have changed the stored addresses.
		if fresh, loadErr := config.Load(configPath); loadErr == nil {
			if fresh.PendingURL != c.PendingURL {
				addresses = addressChoice{}
			}
			c.URL, c.PendingURL = fresh.URL, fresh.PendingURL
		}
		if time.Since(started) > 30*time.Second {
			delay = time.Second
		}
		select {
		case <-ctx.Done():
			return nil
		case <-time.After(delay):
		}
		if delay < 15*time.Second {
			delay = min(delay*2, 15*time.Second)
		}
	}
	return nil
}

// runnerWait is how long the first connection waits for the local runner.
var runnerWait = 20 * time.Second

// confirmReady closes runnerReady when the selected runner answers and then
// writes the marker that an update waits for, retrying while it cannot.
func confirmReady(ctx context.Context, c config.Config, marker, version string, runnerReady chan<- struct{}) {
	pause := func(d time.Duration) bool {
		select {
		case <-ctx.Done():
			return false
		case <-time.After(d):
			return true
		}
	}
	started := time.Now()
	for {
		probeCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
		_, err := ipc.Health(probeCtx, c.StateDir, c.Generation)
		cancel()
		if err == nil {
			break
		}
		interval := 200 * time.Millisecond
		if time.Since(started) > runnerWait {
			interval = 5 * time.Second
		}
		if !pause(interval) {
			return
		}
	}
	close(runnerReady)
	for logged := false; ; logged = true {
		err := store.AtomicJSON(marker, map[string]any{"pid": os.Getpid(), "version": version, "generation": c.Generation})
		if err == nil {
			return
		}
		if !logged {
			log.Printf("write ready marker: %v; retrying", err)
		}
		if !pause(2 * time.Second) {
			return
		}
	}
}

// candidateRetry spaces attempts at an unconfirmed address while the proven one
// works. When the proven one fails, the two alternate.
const candidateRetry = 10 * time.Minute

// addressChoice decides which central address the next connection uses.
type addressChoice struct {
	currentFailed bool
	retryAt       time.Time
}

func (a *addressChoice) useCandidate(c config.Config, now time.Time) bool {
	return c.PendingURL != "" && (a.currentFailed || !now.Before(a.retryAt))
}

func (a *addressChoice) result(candidate, welcomed bool, now time.Time) {
	a.currentFailed = !candidate && !welcomed
	if candidate && !welcomed {
		a.retryAt = now.Add(candidateRetry)
	}
}

// normalizedURL returns scheme://host[/path] without trailing slash, query or
// fragment, or an error when the value is not an absolute HTTP(S) URL.
func normalizedURL(raw string) (*url.URL, string, error) {
	u, err := url.Parse(raw)
	if err != nil {
		return nil, "", err
	}
	if (u.Scheme != "https" && u.Scheme != "http") || u.Host == "" || u.User != nil {
		return nil, "", errors.New("not an absolute HTTP(S) URL")
	}
	return u, strings.ToLower(u.Scheme) + "://" + strings.ToLower(u.Host) + strings.TrimRight(u.EscapedPath(), "/"), nil
}

// adoptPublicURL stores a central-announced URL as a candidate for the next
// connections; the current URL stays until the candidate has proved itself. It
// is https only, except that an http deployment may announce http.
func adoptPublicURL(configPath, currentURL, announced string) error {
	current, currentNormal, err := normalizedURL(currentURL)
	if err != nil {
		return err
	}
	next, nextNormal, err := normalizedURL(announced)
	if err != nil {
		return err
	}
	if next.Scheme != "https" && current.Scheme != "http" {
		return errors.New("public URL must use https")
	}
	if nextNormal == currentNormal {
		nextNormal = "" // Also withdraws a candidate announced by mistake.
	}
	stored, err := config.Load(configPath)
	if err != nil {
		return err
	}
	if stored.PendingURL == nextNormal {
		return nil
	}
	stored.PendingURL = nextNormal
	if err = config.Save(configPath, stored); err != nil {
		return err
	}
	if nextNormal != "" {
		log.Printf("central announced a new URL %s; it replaces %s once it has answered", nextNormal, currentNormal)
	}
	return nil
}

// confirmURL makes a candidate that sent an authenticated welcome the stored
// central URL.
func confirmURL(configPath, previous, confirmed string) {
	stored, err := config.Load(configPath)
	if err == nil {
		stored.URL, stored.PendingURL = confirmed, ""
		err = config.Save(configPath, stored)
	}
	if err != nil {
		log.Printf("store confirmed central URL: %v", err)
		return
	}
	log.Printf("central URL changed from %s to %s", previous, confirmed)
}

func maintenance(ctx context.Context, c config.Config) {
	ticker := time.NewTicker(time.Minute)
	defer ticker.Stop()
	var prunedAt time.Time
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			cleanupCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
			if c.InstallDir != "" {
				if err := install.CleanupRunners(cleanupCtx, c); err != nil && cleanupCtx.Err() == nil {
					log.Printf("runner cleanup: %v", err)
				}
			}
			cancel()
			// Pruning reads every record while holding the job lock.
			if time.Since(prunedAt) < time.Hour {
				continue
			}
			prunedAt = time.Now()
			if err := pruneCompleted(c.StateDir, time.Now()); err != nil {
				log.Printf("completed record cleanup: %v", err)
			}
		}
	}
}

// Retention removes command/result history only after every output byte has a
// durable central ACK. Small ID tombstones preserve dedup without retaining the
// expired command or output. Live jobs and terminals are never expired here.
func pruneCompleted(root string, now time.Time) error {
	lock, err := store.Lock(filepath.Join(root, "jobs.lock"), false)
	if err != nil {
		return err
	}
	defer store.Unlock(lock)
	// This process is root; the runner opens the same lock as the state owner.
	if err = platform.ShareFileWithStateOwner(lock, root); err != nil {
		return err
	}
	records, err := store.List(root)
	if err != nil {
		return err
	}
	var failures []error
	for _, record := range records {
		if err := pruneJob(root, record.Job, now); err != nil {
			failures = append(failures, fmt.Errorf("job %s: %w", record.Job.ID, err))
		}
	}
	return errors.Join(failures...)
}

func pruneJob(root string, job model.Job, now time.Time) error {
	if job.Status == "running" || job.EndedAt == "" {
		return nil
	}
	ended, err := time.Parse(time.RFC3339Nano, job.EndedAt)
	if err != nil || now.Sub(ended) < 30*24*time.Hour {
		return nil
	}
	dir := store.JobDir(root, job.ID)
	end, err := spool.Size(dir)
	if err != nil {
		return err
	}
	ack, err := spool.Acked(dir)
	if err != nil {
		return err
	}
	if ack < end {
		return nil
	}
	tombstone := store.Tombstone(root, job.ID)
	tombstones := filepath.Dir(tombstone)
	if err = os.Mkdir(tombstones, 0755); err != nil && !os.IsExist(err) {
		return err
	}
	// The runner account owns the state directory; never write through a link it planted.
	if err = store.CheckDir(tombstones); err != nil {
		return err
	}
	// The runner must search this directory to reject expired job IDs.
	if err = platform.ShareDirWithStateOwner(tombstones, root); err != nil {
		return err
	}
	data, _ := json.Marshal(map[string]string{"id": job.ID, "expiredAt": now.UTC().Format(time.RFC3339Nano)})
	if err = store.AtomicWrite(tombstone, data, 0644); err != nil {
		return err
	}
	return os.RemoveAll(dir)
}

type streamState struct {
	cursor     int64
	pendingEnd int64
	sentAt     time.Time
	fault      string
}
type connection struct {
	ws         *websocket.Conn
	c          config.Config
	configPath string
	writeMu    sync.Mutex
	mu         sync.Mutex
	streams    map[string]*streamState
	sentStates map[string]string
	settled    map[string]bool
	wakeup     chan struct{}
	health     map[string]runnerHealth
	unreadable map[string]string // last logged record error per job
	// Job directories that are not settled, as of the last listing.
	open     []string
	listedAt time.Time
	jobsTime time.Time
	relist   atomic.Bool
}
type runnerHealth struct {
	checked time.Time
	misses  int
}

// One missed runner probe is not a fault. After a miss the next probe is due
// runnerProbeConfirm later; a second miss means the runner is down or still silent.
const (
	runnerProbeInterval = 5 * time.Second
	runnerProbeConfirm  = time.Second
	runnerProbeTimeout  = time.Second
	// Stay under the central WebSocket frame limit (12 MiB).
	stateBatchLimit = 8 << 20
	// A larger response would make central close the whole connection, which
	// drops every running RPC of this server. Answer with an error instead.
	responseLimit = 11 << 20
)

type pendingState struct {
	job model.Job
	raw string
}

// flushStates sends job states gathered by one sync. A single job keeps the
// original message shape; several jobs travel together so central can commit
// them in one transaction. sentStates is updated only after a successful send.
func (c *connection) flushStates(pending *[]pendingState) error {
	list := *pending
	if len(list) == 0 {
		return nil
	}
	batch := make([]model.Job, 0, len(list))
	raws := make([]string, 0, len(list))
	size := 0
	send := func() error {
		if len(batch) == 0 {
			return nil
		}
		var message any
		if len(batch) == 1 {
			message = map[string]any{"type": "state", "job": batch[0]}
		} else {
			message = map[string]any{"type": "state", "jobs": append([]model.Job(nil), batch...)}
		}
		if err := c.send(message); err != nil {
			return err
		}
		for i, job := range batch {
			c.sentStates[job.ID] = raws[i]
		}
		batch = batch[:0]
		raws = raws[:0]
		size = 0
		return nil
	}
	for _, item := range list {
		if len(batch) > 0 && size+len(item.raw) > stateBatchLimit {
			if err := send(); err != nil {
				return err
			}
		}
		batch = append(batch, item.job)
		raws = append(raws, item.raw)
		size += len(item.raw)
	}
	if err := send(); err != nil {
		return err
	}
	*pending = nil
	return nil
}

func connect(ctx context.Context, c config.Config, configPath, version string) error {
	return connectTo(ctx, c, configPath, version, func() {})
}

// connectTo serves one central connection. It calls welcomed when the central
// has accepted the agent token and sent a valid welcome.
func connectTo(ctx context.Context, c config.Config, configPath, version string, welcomed func()) error {
	u, err := url.Parse(c.URL)
	if err != nil {
		return err
	}
	switch u.Scheme {
	case "https":
		u.Scheme = "wss"
	case "http":
		u.Scheme = "ws"
	case "ws", "wss":
	default:
		return errors.New("central URL must use HTTP(S)")
	}
	u.Path = strings.TrimRight(u.Path, "/") + "/agent"
	u.RawQuery = ""
	u.Fragment = ""
	header := http.Header{}
	header.Set("Authorization", "Bearer "+c.Token)
	ws, response, err := (&websocket.Dialer{HandshakeTimeout: 15 * time.Second}).DialContext(ctx, u.String(), header)
	if err != nil {
		if response != nil {
			return fmt.Errorf("central handshake HTTP %d", response.StatusCode)
		}
		return err
	}
	defer ws.Close()
	parent := ctx
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	conn := &connection{ws: ws, c: c, configPath: configPath, streams: map[string]*streamState{}, sentStates: map[string]string{}, settled: map[string]bool{}, wakeup: make(chan struct{}, 1), health: map[string]runnerHealth{}}
	// SIGTERM, service stop, and an update restart cancel the parent context.
	// Send 1001 before dropping TCP; a bare close is recorded as 1006.
	// Other exits stay abrupt so a fault is not reported as a planned shutdown.
	go func() {
		<-ctx.Done()
		if parent.Err() != nil {
			_ = ws.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(websocket.CloseGoingAway, "shutdown"), time.Now().Add(time.Second))
		}
		_ = ws.Close()
	}()
	ws.SetReadLimit(32 << 20)
	ws.SetReadDeadline(time.Now().Add(60 * time.Second))
	ws.SetPongHandler(func(string) error { return ws.SetReadDeadline(time.Now().Add(60 * time.Second)) })
	hostname, _ := os.Hostname()
	if err = conn.send(map[string]any{"type": "hello", "protocol": model.Protocol, "version": version, "hostname": hostname, "os": runtime.GOOS, "arch": runtime.GOARCH, "user": c.ExecutionUser, "capabilities": []string{"metrics", "uninstall"}}); err != nil {
		return err
	}
	var welcome struct {
		Type      string           `json:"type"`
		Cursors   map[string]int64 `json:"cursors"`
		PublicURL string           `json:"publicUrl"`
		// Present only when the central accepts metrics reports.
		Metrics *struct {
			IntervalMs int64 `json:"intervalMs"`
		} `json:"metrics"`
	}
	if err = ws.ReadJSON(&welcome); err != nil {
		return err
	}
	if welcome.Type != "welcome" {
		return errors.New("central did not send protocol welcome")
	}
	for id, cursor := range welcome.Cursors {
		if store.ValidateID(id) != nil || cursor < 0 {
			return errors.New("invalid welcome cursor")
		}
		conn.streams[id] = &streamState{cursor: cursor}
	}
	welcomed()
	if welcome.PublicURL != "" {
		if err := adoptPublicURL(configPath, c.URL, welcome.PublicURL); err != nil {
			log.Printf("central public URL ignored: %v", err)
		}
	}
	errorsCh := make(chan error, 1)
	if welcome.Metrics != nil && time.Duration(welcome.Metrics.IntervalMs)*time.Millisecond >= minMetricsInterval {
		go conn.reportMetrics(ctx, time.Duration(welcome.Metrics.IntervalMs)*time.Millisecond)
	}
	go func() {
		err := conn.pump(ctx)
		if err != nil {
			select {
			case errorsCh <- err:
			default:
			}
			ws.Close()
		}
	}()
	for {
		var raw json.RawMessage
		if err = ws.ReadJSON(&raw); err != nil {
			select {
			case pumpErr := <-errorsCh:
				return pumpErr
			default:
				return err
			}
		}
		ws.SetReadDeadline(time.Now().Add(60 * time.Second))
		var message struct {
			Type   string `json:"type"`
			JobID  string `json:"jobId"`
			Offset int64  `json:"offset"`
		}
		if err = json.Unmarshal(raw, &message); err != nil {
			return err
		}
		switch message.Type {
		case "request":
			var request model.Request
			if err = json.Unmarshal(raw, &request); err != nil {
				return err
			}
			go conn.respond(ctx, request)
		case "ack":
			if err = conn.ack(message.JobID, message.Offset); err != nil {
				return err
			}
		}
	}
}

// minMetricsInterval bounds how often a central may ask for samples.
var minMetricsInterval = 5 * time.Second

// reportMetrics sends a resource sample each interval. A failed send ends the
// loop; the connection itself detects the broken socket.
func (c *connection) reportMetrics(ctx context.Context, interval time.Duration) {
	collector := metrics.New()
	collector.Collect(time.Now())
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case now := <-ticker.C:
			if err := c.send(map[string]any{"type": "metrics", "at": now.UTC().Format(time.RFC3339), "sample": collector.Collect(now)}); err != nil {
				return
			}
		}
	}
}

func (c *connection) send(message any) error {
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	c.ws.SetWriteDeadline(time.Now().Add(15 * time.Second))
	return c.ws.WriteJSON(message)
}
func (c *connection) ack(id string, offset int64) error {
	if err := store.ValidateID(id); err != nil {
		return err
	}
	c.mu.Lock()
	defer func() {
		c.mu.Unlock()
		select {
		case c.wakeup <- struct{}{}:
		default:
		}
	}()
	s := c.streams[id]
	if s == nil || offset < s.cursor {
		return nil
	}
	if offset > s.pendingEnd && offset != s.cursor {
		return errors.New("unexpected output ACK offset")
	}
	// The central ACK is already durable even if local cleanup fails. Retain
	// its cursor so syncJobs retries cleanup without rereading deleted history.
	s.cursor = offset
	if offset >= s.pendingEnd {
		s.pendingEnd = 0
	}
	if err := spool.Ack(store.JobDir(c.c.StateDir, id), offset); err != nil {
		return c.outputFault(id, s, err)
	}
	return nil
}

// Called with c.mu held. A local spool failure must not disconnect unrelated
// jobs or RPCs. Retry from the centrally durable cursor; report each fault once.
func (c *connection) outputFault(id string, s *streamState, err error) error {
	message := id + ": " + err.Error()
	if s.fault == message {
		return nil
	}
	if err := c.send(map[string]any{"type": "fault", "message": message}); err != nil {
		return err
	}
	s.fault = message
	return nil
}

func (c *connection) pump(ctx context.Context) error {
	ticker := time.NewTicker(150 * time.Millisecond)
	defer ticker.Stop()
	ping := time.NewTicker(20 * time.Second)
	defer ping.Stop()
	for {
		if err := c.syncJobs(); err != nil {
			return err
		}
		select {
		case <-ctx.Done():
			return nil
		case <-ticker.C:
		case <-c.wakeup:
		case <-ping.C:
			if err := c.ws.WriteControl(websocket.PingMessage, nil, time.Now().Add(5*time.Second)); err != nil {
				return err
			}
		}
	}
}

// jobsRelist is the longest time between two listings of the job directory.
const jobsRelist = 10 * time.Second

// openJobs returns the jobs that are not settled. The directory may hold many
// thousands of finished jobs, so it is listed again only when it changed. A
// change right after a listing can carry the same timestamp; a timestamp is
// therefore trusted only once it is older than its listing by a margin. The
// periodic listing covers file systems that do not maintain the timestamp.
func (c *connection) openJobs() ([]string, error) {
	var changed time.Time
	if info, err := os.Stat(filepath.Join(c.c.StateDir, "jobs")); err == nil {
		changed = info.ModTime()
	}
	ids := c.open
	if c.relist.Swap(false) || changed.IsZero() || !changed.Equal(c.jobsTime) || c.listedAt.Sub(changed) < 2*time.Second || time.Since(c.listedAt) > jobsRelist {
		now := time.Now()
		var err error
		if ids, err = store.ListIDs(c.c.StateDir); err != nil {
			return nil, err
		}
		c.listedAt, c.jobsTime = now, changed
	}
	c.open = make([]string, 0, 16)
	for _, id := range ids {
		if !c.settled[id] {
			c.open = append(c.open, id)
		}
	}
	return c.open, nil
}

// syncJobs runs every pump tick. A finished job whose state was sent and whose
// output is fully ACKed and cleaned up is settled: later ticks skip it without
// reading its files. Each new connection starts unsettled to resend states.
func (c *connection) syncJobs() error {
	ids, err := c.openJobs()
	if err != nil {
		c.send(map[string]any{"type": "fault", "message": "read job inventory: " + err.Error()})
		return err
	}
	var pending []pendingState
	for _, id := range ids {
		record, err := store.ReadRecord(c.c.StateDir, id)
		if os.IsNotExist(err) {
			continue
		}
		if err != nil {
			// One job's metadata must not drop the central connection.
			if message := err.Error(); c.unreadable[id] != message {
				if c.unreadable == nil {
					c.unreadable = map[string]string{}
				}
				c.unreadable[id] = message
				log.Printf("skip job %s until its record is readable: %v", id, err)
			}
			continue
		}
		job := record.Job
		if job.Status == "running" {
			health := c.health[record.Owner]
			interval := runnerProbeInterval
			if health.misses > 0 {
				interval = runnerProbeConfirm
			}
			if time.Since(health.checked) > interval {
				ctx, cancel := context.WithTimeout(context.Background(), runnerProbeTimeout)
				_, probeErr := ipc.Health(ctx, c.c.StateDir, record.Owner)
				cancel()
				health.checked = time.Now()
				if probeErr != nil {
					health.misses++
				} else {
					health.misses = 0
				}
				c.health[record.Owner] = health
			}
			if health.misses >= 2 {
				job.Error = "runner unavailable; execution state cannot be confirmed"
				job.ErrorCode = "RUNNER_UNAVAILABLE"
			}
		}
		b, _ := json.Marshal(job)
		raw := string(b)
		if c.sentStates[job.ID] != raw {
			pending = append(pending, pendingState{job: job, raw: raw})
			// The fault must follow the stored state, so flush before sending it.
			if isRuntimeFault(job) {
				if err = c.flushStates(&pending); err != nil {
					return err
				}
				if err = c.send(map[string]any{"type": "fault", "message": job.ID + ": " + job.Error}); err != nil {
					return err
				}
			}
		}
		c.mu.Lock()
		s := c.streams[job.ID]
		if s == nil {
			s = &streamState{}
			c.streams[job.ID] = s
		}
		if s.pendingEnd > s.cursor && time.Since(s.sentAt) < 10*time.Second {
			c.mu.Unlock()
			continue
		}
		dir := store.JobDir(c.c.StateDir, job.ID)
		// Welcome cursors are durable too; persist ACKs even if the prior socket
		// disconnected before its final ACK reached the agent.
		if err = spool.Ack(dir, s.cursor); err != nil {
			ackErr := err
			if err = c.flushStates(&pending); err != nil {
				c.mu.Unlock()
				return err
			}
			err = c.outputFault(job.ID, s, ackErr)
			c.mu.Unlock()
			if err != nil {
				return err
			}
			continue
		}
		data, readErr := spool.Read(dir, s.cursor)
		if readErr != nil {
			if err = c.flushStates(&pending); err != nil {
				c.mu.Unlock()
				return err
			}
			err = c.outputFault(job.ID, s, readErr)
			c.mu.Unlock()
			if err != nil {
				return err
			}
			continue
		}
		s.fault = ""
		if len(data) == 0 {
			// A finished job's output no longer grows, so nothing remains.
			if job.Status != "running" {
				c.settled[job.ID] = true
			}
			c.mu.Unlock()
			continue
		}
		offset := s.cursor
		s.pendingEnd = offset + int64(len(data))
		s.sentAt = time.Now()
		c.mu.Unlock()
		if err = c.flushStates(&pending); err != nil {
			return err
		}
		if err = c.send(map[string]any{"type": "output", "jobId": job.ID, "offset": offset, "data": base64.StdEncoding.EncodeToString(data)}); err != nil {
			return err
		}
	}
	return c.flushStates(&pending)
}

// missingJob explains a job ID this server has no record of: either retention
// removed it, or job.start has not created it yet.
func missingJob(root, id string) error {
	if store.ValidateID(id) == nil {
		if store.Quarantined(root, id) {
			return &model.RPCError{Code: "JOB_EXPIRED", Message: "The record of this job on the server was damaged and has been set aside."}
		}
		if _, err := os.Stat(store.Tombstone(root, id)); err == nil {
			return &model.RPCError{Code: "JOB_EXPIRED", Message: "This job finished more than 30 days ago and its record was removed from the server."}
		}
	}
	return &model.RPCError{Code: "JOB_NOT_FOUND", Message: "The server has no record of this job. It may not have started yet."}
}

func isRuntimeFault(job model.Job) bool {
	if job.Error == "" {
		return false
	}
	switch job.ErrorCode {
	case "OUTPUT_STORAGE", "RUNNER_STOPPED", "RUNNER_UNAVAILABLE":
		return true
	}
	return false
}
func (c *connection) respond(ctx context.Context, request model.Request) {
	result, err := c.dispatch(ctx, request)
	response := model.Response{Type: "response", ID: request.ID, Result: result}
	if err != nil {
		response.Result = nil
		response.Error = &model.RPCError{Code: "operation_failed", Message: err.Error()}
		var rpcErr *model.RPCError
		if errors.As(err, &rpcErr) {
			response.Error = rpcErr
		}
	}
	if ctx.Err() != nil {
		return
	}
	if b, marshalErr := json.Marshal(response); marshalErr == nil && len(b) > responseLimit {
		response.Result = nil
		response.Error = &model.RPCError{Code: "RESPONSE_TOO_LARGE", Message: fmt.Sprintf("The result of %s is %d bytes, over the %d-byte limit. Request a smaller part, for example a narrower path or a smaller limit.", request.Method, len(b), responseLimit)}
	}
	if err = c.send(response); err != nil {
		c.ws.Close()
	}
}
func (c *connection) dispatch(ctx context.Context, request model.Request) (any, error) {
	if request.Method == "agent.update" {
		var p struct {
			ManifestURL string `json:"manifestUrl"`
		}
		if err := json.Unmarshal(request.Params, &p); err != nil {
			return nil, err
		}
		if p.ManifestURL == "" {
			return nil, errors.New("manifestUrl is required")
		}
		if err := install.StartUpdate(c.configPath, p.ManifestURL); err != nil {
			return nil, err
		}
		return map[string]bool{"accepted": true}, nil
	}
	if request.Method == "agent.uninstall" {
		// An explicit removal request: the detached uninstaller ends running
		// work and deletes this installation after this reply is sent.
		if err := install.StartUninstall(c.configPath); err != nil {
			return nil, err
		}
		return map[string]bool{"accepted": true}, nil
	}
	generation := c.c.Generation
	if strings.HasPrefix(request.Method, "file.transfer.") && request.Method != "file.transfer.open" {
		var p struct {
			Generation string `json:"generation"`
		}
		if err := json.Unmarshal(request.Params, &p); err != nil {
			return nil, err
		}
		if err := store.ValidateGeneration(p.Generation); err != nil {
			return nil, err
		}
		generation = p.Generation
	}
	if request.Method != "job.start" && request.Method != "terminal.create" && request.Method != "job.list" && !strings.HasPrefix(request.Method, "file.") {
		var p struct {
			ID string `json:"id"`
		}
		if err := json.Unmarshal(request.Params, &p); err != nil {
			return nil, err
		}
		record, err := store.ReadRecord(c.c.StateDir, p.ID)
		if errors.Is(err, os.ErrNotExist) {
			return nil, missingJob(c.c.StateDir, p.ID)
		}
		if err != nil {
			return nil, err
		}
		generation = record.Owner
		if request.Method == "job.status" {
			return record.Job, nil
		}
	}
	result, err := ipc.Call(ctx, c.c.StateDir, generation, request)
	if request.Method == "job.start" || request.Method == "terminal.create" {
		c.relist.Store(true)
	}
	return result, err
}
