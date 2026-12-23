//go:build darwin

package install

import (
	"context"

	"hostherd/agent/internal/config"
)

// ProtectRunners concerns Linux memory settings only.
func ProtectRunners(context.Context, config.Config) error { return nil }

func (i *installer) handOverOutput(context.Context, string) {}
