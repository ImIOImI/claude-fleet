package session

import (
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
)

func execTree(t *testing.T) string {
	t.Helper()
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(root, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(root, "bin"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "bin", "ok.sh"), []byte("#!/bin/sh\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	return root + "/"
}

func TestCheckExecPath(t *testing.T) {
	uid := os.Getuid()
	pre := execTree(t)
	if err := CheckExecPath(pre+"bin/ok.sh", pre, uid); err != nil {
		t.Fatalf("ok: %v", err)
	}
	bad := map[string]string{
		"relative":       "bin/ok.sh",
		"outside prefix": "/etc/passwd",
		"dot-dot":        pre + "bin/../bin/ok.sh",
		"missing":        pre + "bin/nope.sh",
		"prefix itself":  strings.TrimSuffix(pre, "/"),
		"sibling prefix": strings.TrimSuffix(pre, "/") + "x/bin/ok.sh",
	}
	for name, p := range bad {
		if err := CheckExecPath(p, pre, uid); err == nil || !strings.HasPrefix(err.Error(), "script: exec ") {
			t.Errorf("%s: want a script: exec error, got %v", name, err)
		}
	}
	if err := CheckExecPath(pre+"bin/ok.sh", pre, uid+1); err == nil || !strings.Contains(err.Error(), "is not owned by uid") {
		t.Errorf("owner: %v", err)
	}
	if err := os.Symlink("/bin/sh", filepath.Join(pre, "bin", "link")); err != nil {
		t.Fatal(err)
	}
	if err := CheckExecPath(pre+"bin/link", pre, uid); err == nil || !strings.Contains(err.Error(), "resolves outside") {
		t.Errorf("symlink out: %v", err)
	}
	if err := os.WriteFile(filepath.Join(pre, "bin", "noexec"), []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := CheckExecPath(pre+"bin/noexec", pre, uid); err == nil || !strings.Contains(err.Error(), "not an executable regular file") {
		t.Errorf("noexec: %v", err)
	}
	if err := os.Mkdir(filepath.Join(pre, "bin", "adir"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := CheckExecPath(pre+"bin/adir", pre, uid); err == nil || !strings.Contains(err.Error(), "not an executable regular file") {
		t.Errorf("dir: %v", err)
	}
	if err := os.Chmod(filepath.Join(pre, "bin"), 0o777); err != nil {
		t.Fatal(err)
	}
	if err := CheckExecPath(pre+"bin/ok.sh", pre, uid); err == nil || !strings.Contains(err.Error(), "group- or world-writable") {
		t.Errorf("writable dir: %v", err)
	}
}

func TestCheckExecPathWritableAtEveryLevel(t *testing.T) {
	uid := os.Getuid()
	for _, level := range []string{"", "bin", "bin/ok.sh"} {
		for _, bit := range []os.FileMode{0o020, 0o002} {
			pre := execTree(t)
			p := filepath.Join(pre, level)
			fi, err := os.Stat(p)
			if err != nil {
				t.Fatal(err)
			}
			if err := os.Chmod(p, fi.Mode().Perm()|bit); err != nil {
				t.Fatal(err)
			}
			if err := CheckExecPath(pre+"bin/ok.sh", pre, uid); err == nil || !strings.Contains(err.Error(), "group- or world-writable") {
				t.Errorf("level %q bit %o: %v", level, bit, err)
			}
		}
	}
}

// Ownership by another uid can't be set up without root, so the stat is faked per component.
func TestCheckExecPathOwnerAtEveryLevel(t *testing.T) {
	uid := os.Getuid()
	pre := execTree(t)
	defer func() { lstat = os.Lstat }()
	for _, level := range []string{strings.TrimSuffix(pre, "/"), pre + "bin", pre + "bin/ok.sh"} {
		lstat = func(name string) (os.FileInfo, error) {
			fi, err := os.Lstat(name)
			if err != nil || name != level {
				return fi, err
			}
			return foreignOwner{fi}, nil
		}
		if err := CheckExecPath(pre+"bin/ok.sh", pre, uid); err == nil || !strings.Contains(err.Error(), level+" is not owned by uid") {
			t.Errorf("level %q: %v", level, err)
		}
	}
}

type foreignOwner struct{ os.FileInfo }

func (f foreignOwner) Sys() any {
	st := *f.FileInfo.Sys().(*syscall.Stat_t)
	st.Uid++
	return &st
}

// A symlink in a directory the check never walks must not decide what runs: the resolved path is executed.
func TestResolveExecPathReturnsTheRealPath(t *testing.T) {
	uid := os.Getuid()
	pre := execTree(t)
	if err := os.Mkdir(filepath.Join(pre, "open"), 0o777); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(filepath.Join(pre, "open"), 0o777); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(pre+"bin/ok.sh", filepath.Join(pre, "open", "link")); err != nil {
		t.Fatal(err)
	}
	outside := t.TempDir() + "/link"
	if err := os.Symlink(pre+"bin/ok.sh", outside); err != nil {
		t.Fatal(err)
	}
	if err := CheckExecPath(outside, pre, uid); err == nil || !strings.Contains(err.Error(), "not a clean absolute path") {
		t.Errorf("link from outside: %v", err)
	}
	real, err := resolveExecPath(pre+"open/link", pre, uid)
	if err != nil || real != pre+"bin/ok.sh" {
		t.Fatalf("real %q err %v", real, err)
	}
}
