//go:build linux

package platform

import (
	"os"
	"os/exec"
	"strings"
	"testing"
)

func TestChildrenDoNotInheritRunnerProtection(t *testing.T) {
	const path = "/proc/self/oom_score_adj"
	original, err := os.ReadFile(path)
	if err != nil {
		t.Skip(err)
	}
	if err = os.WriteFile(path, []byte("-500"), 0); err != nil {
		t.Skip("lowering the OOM score needs CAP_SYS_RESOURCE")
	}
	defer os.WriteFile(path, original, 0)
	var out strings.Builder
	cmd := exec.Command("cat", path)
	cmd.Stdout = &out
	if err = StartWithoutProtection(cmd.Start); err != nil {
		t.Fatal(err)
	}
	if err = cmd.Wait(); err != nil || out.String() != "0\n" {
		t.Fatalf("child score %q %v", out.String(), err)
	}
	if b, _ := os.ReadFile(path); string(b) != "-500\n" {
		t.Fatalf("runner score %q", b)
	}
}
