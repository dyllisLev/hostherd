package install

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"runtime"
	"strings"
	"time"

	"github.com/gorilla/websocket"
	"hostherd/agent/internal/config"
)

// VerifyCentral checks, without sending any credential, that a central address
// serves this installation's release: its manifest must carry a signature of
// the pinned key. An unrelated host reached through a mistyped address cannot
// show that, so it never receives the agent token. The manifest is public, so
// this does not replace HTTPS or the authenticated welcome that follows.
// Local setups without a pinned key skip the check.
func VerifyCentral(ctx context.Context, centralURL, publicKey string) error {
	if publicKey == "" {
		return nil
	}
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, strings.TrimRight(centralURL, "/")+"/downloads/manifest.json", nil)
	if err != nil {
		return err
	}
	// Like the agent connection: no proxy, and a redirect is not this address.
	client := &http.Client{Transport: &http.Transport{DisableKeepAlives: true}, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("release manifest: HTTP %d", resp.StatusCode)
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return err
	}
	_, err = VerifyManifest(data, publicKey)
	return err
}

// unfinishedEnrollment returns the stored enrollment of an installation that
// failed after enrolling, so a retry continues with it. Without one it returns
// nil: nothing is stored, or what is stored cannot be used with this server.
// A finished installation is an error. started tells whether the installation
// got as far as its communication service, for configurations of older versions.
func unfinishedEnrollment(ctx context.Context, path, serverURL, account string, started bool) (*config.Config, error) {
	if _, err := os.Lstat(path); os.IsNotExist(err) {
		return nil, nil
	} else if err != nil {
		return nil, err
	}
	c, err := config.Load(path)
	if err != nil {
		return nil, fmt.Errorf("existing agent configuration: %w", err)
	}
	if !c.Installing && started {
		return nil, fmt.Errorf("already enrolled; use the web update action for an installed agent")
	}
	if !strings.EqualFold(strings.TrimRight(c.URL, "/"), serverURL) {
		return nil, nil
	}
	if c.ExecutionUser != account {
		return nil, fmt.Errorf("an unfinished installation belongs to %q; run the installer again from that account", c.ExecutionUser)
	}
	if credentialRejected(ctx, c) {
		return nil, nil
	}
	return &c, nil
}

// credentialRejected reports whether the central refuses the stored token, for
// example because the server was removed there after the failed installation.
func credentialRejected(ctx context.Context, c config.Config) bool {
	u, err := url.Parse(strings.TrimRight(c.URL, "/") + "/agent")
	if err != nil {
		return false
	}
	u.Scheme = strings.Replace(u.Scheme, "http", "ws", 1)
	ws, response, err := (&websocket.Dialer{HandshakeTimeout: 15 * time.Second}).DialContext(ctx, u.String(), http.Header{"Authorization": {"Bearer " + c.Token}})
	if err == nil {
		ws.Close()
		return false
	}
	return response != nil && (response.StatusCode == http.StatusUnauthorized || response.StatusCode == http.StatusForbidden)
}

// enroll exchanges the one-time code for this server's credential.
func enroll(ctx context.Context, client *http.Client, serverURL, code, version, account string) (config.Config, error) {
	var c config.Config
	hostname, err := os.Hostname()
	if err != nil {
		return c, err
	}
	body, _ := json.Marshal(map[string]string{"code": code, "hostname": hostname, "os": runtime.GOOS, "arch": runtime.GOARCH, "version": version, "executionUser": account})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, serverURL+"/api/agent/enroll", bytes.NewReader(body))
	if err != nil {
		return c, err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := client.Do(req)
	if err != nil {
		return c, err
	}
	defer resp.Body.Close()
	// Enrollment responses contain a credential; do not include their body in errors.
	if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusCreated {
		return c, fmt.Errorf("enrollment failed: HTTP %d", resp.StatusCode)
	}
	var enrolled struct {
		ServerID      string `json:"serverId"`
		Token         string `json:"token"`
		URL           string `json:"url"`
		ExecutionUser string `json:"executionUser"`
	}
	if err = json.NewDecoder(io.LimitReader(resp.Body, 65536)).Decode(&enrolled); err != nil {
		return c, errors.New("invalid enrollment response")
	}
	if enrolled.ServerID == "" || enrolled.Token == "" || enrolled.ExecutionUser == "" {
		return c, errors.New("incomplete enrollment response")
	}
	if enrolled.ExecutionUser != account {
		return c, fmt.Errorf("central returned execution user %q, detected %q", enrolled.ExecutionUser, account)
	}
	if err = validateHTTPS(enrolled.URL); err != nil {
		return c, errors.New("invalid enrolled server URL")
	}
	return config.Config{URL: enrolled.URL, Token: enrolled.Token, ServerID: enrolled.ServerID, ExecutionUser: account}, nil
}

// finishInstall clears the unfinished mark. The running agent may have changed
// the configuration meanwhile, so it is read again.
func finishInstall(path string) error {
	c, err := config.Load(path)
	if err != nil {
		return err
	}
	c.Installing = false
	return config.Save(path, c)
}
