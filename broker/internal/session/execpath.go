package session

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"syscall"
)

var lstat = os.Lstat

// CheckExecPath admits only an image-baked executable: every component from prefix down owned by owner and not group/world-writable.
func CheckExecPath(p, prefix string, owner int) error {
	_, err := resolveExecPath(p, prefix, owner)
	return err
}

// resolveExecPath returns the checked real path; the caller execs that, not p, so no unchecked symlink is followed later.
func resolveExecPath(p, prefix string, owner int) (string, error) {
	bad := func(why string) error { return fmt.Errorf("script: exec %s: %s", p, why) }
	if filepath.Clean(p) != p || !strings.HasPrefix(p, prefix) {
		return "", bad("not a clean absolute path under " + prefix)
	}
	real, err := filepath.EvalSymlinks(p)
	if err != nil {
		return "", bad("not found")
	}
	if !strings.HasPrefix(real, prefix) {
		return "", bad("resolves outside " + prefix)
	}
	cur := filepath.Clean(prefix)
	parts := strings.Split(strings.TrimPrefix(real, prefix), "/")
	for i := -1; i < len(parts); i++ {
		if i >= 0 {
			cur = filepath.Join(cur, parts[i])
		}
		fi, err := lstat(cur)
		if err != nil {
			return "", bad("not found")
		}
		st, ok := fi.Sys().(*syscall.Stat_t)
		if !ok || int(st.Uid) != owner {
			return "", bad(fmt.Sprintf("%s is not owned by uid %d", cur, owner))
		}
		if fi.Mode().Perm()&0o022 != 0 {
			return "", bad(cur + " is group- or world-writable")
		}
	}
	fi, err := lstat(real)
	if err != nil || !fi.Mode().IsRegular() || fi.Mode().Perm()&0o111 == 0 {
		return "", bad("not an executable regular file")
	}
	return real, nil
}
