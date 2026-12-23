//go:build linux || darwin

package files

import (
	"os"
	"syscall"
)

// keepOwner gives a replacement the replaced file's owner when the runner runs
// as root; other accounts can only create files they own.
func keepOwner(f *os.File, replaced os.FileInfo) error {
	s, ok := replaced.Sys().(*syscall.Stat_t)
	if !ok || os.Geteuid() != 0 {
		return nil
	}
	return f.Chown(int(s.Uid), int(s.Gid))
}

// applyNewFileMode gives a finished upload the mode an ordinary new file gets:
// 0666 less the umask. The umask cannot be read without changing it for the
// whole process, so an empty file created next to the upload shows the result.
func applyNewFileMode(f *os.File) error {
	probe := f.Name() + "-mode"
	p, err := os.OpenFile(probe, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0666)
	if err != nil {
		return err
	}
	defer os.Remove(probe)
	defer p.Close()
	info, err := p.Stat()
	if err != nil {
		return err
	}
	current, err := f.Stat()
	if err != nil || current.Mode().Perm() == info.Mode().Perm() {
		return err // Some file systems have fixed modes and reject chmod.
	}
	return f.Chmod(info.Mode().Perm())
}
