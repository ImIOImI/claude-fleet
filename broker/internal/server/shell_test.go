package server

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/ImIOImI/claude-fleet/broker/internal/proto"
)

func TestShellCreateAttachAndList(t *testing.T) {
	c, root := startScriptServer(t)
	sh := filepath.Join(root, "sh")
	if err := os.WriteFile(sh, []byte("#!/bin/sh\nexec cat\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("SHELL", sh)
	for _, req := range []proto.CreateRequest{
		{ID: "sh-bad", Shell: true, Args: []string{"x"}},
		{ID: "sh-bad", Shell: true, Script: &proto.ScriptSpec{Run: "true"}},
	} {
		_ = proto.WriteJSONFrame(c, proto.FrameCreate, req)
		var bad proto.CreateResponse
		_ = json.Unmarshal(expectFrame(t, c, proto.FrameCreated), &bad)
		if bad.OK || bad.Error != "shell: args, script and headless are not allowed" {
			t.Fatalf("refused combo: %+v", bad)
		}
	}
	_ = proto.WriteJSONFrame(c, proto.FrameCreate, proto.CreateRequest{ID: "sh-1", Cols: 80, Rows: 24, Shell: true})
	var ok proto.CreateResponse
	_ = json.Unmarshal(expectFrame(t, c, proto.FrameCreated), &ok)
	if !ok.OK {
		t.Fatalf("create: %+v", ok)
	}
	_ = proto.WriteJSONFrame(c, proto.FrameCreate, proto.CreateRequest{ID: "cl-1", Cols: 80, Rows: 24})
	expectFrame(t, c, proto.FrameCreated)

	_ = proto.WriteJSONFrame(c, proto.FrameAttach, proto.AttachRequest{ID: "sh-1", Channel: 3})
	var a proto.AttachResponse
	_ = json.Unmarshal(expectFrame(t, c, proto.FrameAttached), &a)
	if !a.OK {
		t.Fatalf("attach: %+v", a)
	}
	_ = proto.WriteFrame(c, proto.FrameInput, proto.EncodeChannelData(3, []byte("hello\n")))
	var got []byte
	for !bytes.Contains(got, []byte("hello")) {
		ch, body, err := proto.DecodeChannelData(readUntilFrame(t, c, proto.FrameOutput))
		if err != nil || ch != 3 {
			t.Fatalf("output: ch=%d err=%v", ch, err)
		}
		got = append(got, body...)
	}

	_ = proto.WriteJSONFrame(c, proto.FrameList, struct{}{})
	var list proto.SessionsResponse
	_ = json.Unmarshal(readUntilFrame(t, c, proto.FrameSessions), &list)
	shells := map[string]bool{}
	for _, s := range list.Sessions {
		shells[s.ID] = s.Shell
	}
	if len(shells) != 2 || !shells["sh-1"] || shells["cl-1"] {
		t.Fatalf("list: %+v", list)
	}
	_ = proto.WriteFrame(c, proto.FrameStatus, []byte("{}"))
	var st proto.StateNotice
	_ = json.Unmarshal(readUntilFrame(t, c, proto.FrameState), &st)
	for _, s := range st.Sessions {
		if s.Shell != (s.ID == "sh-1") {
			t.Fatalf("state: %+v", st.Sessions)
		}
	}
}
