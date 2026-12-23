//go:build !linux

package platform

// StartWithoutProtection only matters for the Linux OOM score.
func StartWithoutProtection(start func() error) error { return start() }
