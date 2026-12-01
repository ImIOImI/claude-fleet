package server

import (
	"context"
	"encoding/json"
	"net"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/ImIOImI/claude-fleet/broker/internal/activity"
	"github.com/ImIOImI/claude-fleet/broker/internal/proto"
	"github.com/ImIOImI/claude-fleet/broker/internal/session"
)

func startScriptServer(t *testing.T) (net.Conn, string) {
	t.Helper()
	root, _ := filepath.EvalSymlinks(t.TempDir())
	sock := filepath.Join(root, "b.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	mgr := session.NewManager(session.ManagerConfig{ClaudeExec: "/bin/cat", RingBufBytes: 1024, Script: session.ScriptConfig{DirRoot: root + "/", ExecPrefix: root + "/", ExecOwner: os.Getuid()}})
	srv := New(mgr)
	ctx, cancel := context.WithCancel(context.Background())
	go func() { _ = srv.Serve(ctx, ln) }()
	c, err := net.Dial("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = c.Close(); cancel(); _ = ln.Close(); mgr.CloseAll() })
	return c, root
}

func TestScriptCreateResultAndFeatures(t *testing.T) {
	c, root := startScriptServer(t)
	_ = proto.WriteJSONFrame(c, proto.FrameCreate, proto.CreateRequest{ID: "auto-a-b", Args: []string{"x"}, Script: &proto.ScriptSpec{Run: "true", Dir: root + "/automations/a", TimeoutMs: 5000}})
	var bad proto.CreateResponse
	_ = json.Unmarshal(expectFrame(t, c, proto.FrameCreated), &bad)
	if bad.OK || bad.Error != "script: args are not allowed" {
		t.Fatalf("args+script: %+v", bad)
	}
	_ = proto.WriteJSONFrame(c, proto.FrameCreate, proto.CreateRequest{ID: "auto-a-x", Script: &proto.ScriptSpec{Run: "true", Dir: "/etc", TimeoutMs: 5000}})
	_ = json.Unmarshal(expectFrame(t, c, proto.FrameCreated), &bad)
	if bad.OK || bad.Error == "" || bad.Error[:8] != "script: " {
		t.Fatalf("bad spec: %+v", bad)
	}
	_ = proto.WriteJSONFrame(c, proto.FrameCreate, proto.CreateRequest{ID: "auto-a-b", Script: &proto.ScriptSpec{Run: `echo '{"todo":{"title":"t"}}'; echo e >&2; exit 10`, Env: map[string]string{"FLEET_RUN_ID": "r"}, Dir: root + "/automations/a", TimeoutMs: 5000}})
	var ok proto.CreateResponse
	_ = json.Unmarshal(expectFrame(t, c, proto.FrameCreated), &ok)
	if !ok.OK {
		t.Fatalf("create: %+v", ok)
	}
	var res proto.ResultResponse
	deadline := time.Now().Add(5 * time.Second)
	for {
		_ = proto.WriteJSONFrame(c, proto.FrameResult, proto.ResultRequest{ID: "auto-a-b"})
		_ = json.Unmarshal(expectFrame(t, c, proto.FrameResulted), &res)
		if !res.Alive || time.Now().After(deadline) {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	if !res.OK || res.Alive || res.ExitCode != 10 || string(res.Stdout) != "{\"todo\":{\"title\":\"t\"}}\n" || string(res.Stderr) != "e\n" || res.Ended != "exit" || res.ID != "auto-a-b" {
		t.Fatalf("result: %+v", res)
	}
	_ = proto.WriteJSONFrame(c, proto.FrameList, struct{}{})
	var list proto.SessionsResponse
	_ = json.Unmarshal(expectFrame(t, c, proto.FrameSessions), &list)
	if len(list.Sessions) != 1 || list.Sessions[0].ID != "auto-a-b" {
		t.Fatalf("list: %+v", list)
	}
	_ = proto.WriteJSONFrame(c, proto.FrameResult, proto.ResultRequest{ID: "auto-a-b", Release: true})
	expectFrame(t, c, proto.FrameResulted)
	_ = proto.WriteJSONFrame(c, proto.FrameResult, proto.ResultRequest{ID: "auto-a-b"})
	var gone proto.ResultResponse
	_ = json.Unmarshal(expectFrame(t, c, proto.FrameResulted), &gone)
	if gone.OK || gone.Error != session.ErrNotFound.Error() {
		t.Fatalf("released session still answers: %+v", gone)
	}
	_ = proto.WriteFrame(c, proto.FrameResult, []byte("{}"))
	_ = json.Unmarshal(expectFrame(t, c, proto.FrameResulted), &gone)
	if gone.OK || gone.Error != "bad request" {
		t.Fatalf("no id: %+v", gone)
	}
	_ = proto.WriteFrame(c, proto.FrameStatus, []byte("{}"))
	var st proto.StateNotice
	_ = json.Unmarshal(expectFrame(t, c, proto.FrameState), &st)
	if len(st.Features) != 1 || st.Features[0] != proto.FeatureScript {
		t.Fatalf("features: %+v", st.Features)
	}
}

func TestResultOnAClaudeSessionIsRefused(t *testing.T) {
	c, _ := startScriptServer(t)
	_ = proto.WriteJSONFrame(c, proto.FrameCreate, proto.CreateRequest{ID: "pty1", Cols: 80, Rows: 24})
	expectFrame(t, c, proto.FrameCreated)
	_ = proto.WriteJSONFrame(c, proto.FrameResult, proto.ResultRequest{ID: "pty1", Release: true})
	var r proto.ResultResponse
	_ = json.Unmarshal(expectFrame(t, c, proto.FrameResulted), &r)
	if r.OK || r.Error != "not a script session" {
		t.Fatalf("pty: %+v", r)
	}
}

func TestScriptSessionRefusesAttach(t *testing.T) {
	c, root := startScriptServer(t)
	_ = proto.WriteJSONFrame(c, proto.FrameCreate, proto.CreateRequest{ID: "auto-c-d", Script: &proto.ScriptSpec{Run: "sleep 5", Dir: root + "/automations/a", TimeoutMs: 6000}})
	expectFrame(t, c, proto.FrameCreated)
	_ = proto.WriteJSONFrame(c, proto.FrameAttach, proto.AttachRequest{ID: "auto-c-d", Channel: 1})
	var a proto.AttachResponse
	_ = json.Unmarshal(expectFrame(t, c, proto.FrameAttached), &a)
	if a.OK || a.Error != "script session" {
		t.Fatalf("attach: %+v", a)
	}
	// The channel was not bound: input on it is dropped, not fed anywhere.
	_ = proto.WriteFrame(c, proto.FrameInput, proto.EncodeChannelData(1, []byte("x")))
	_ = proto.WriteJSONFrame(c, proto.FrameList, struct{}{})
	expectFrame(t, c, proto.FrameSessions)
}

func TestScriptCreateIsRefusedWhileDraining(t *testing.T) {
	r := startDrainRig(t, func(int) activity.Kind { return activity.Idle })
	r.d.Start()
	c, err := net.Dial("unix", r.main)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	_ = proto.WriteJSONFrame(c, proto.FrameCreate, proto.CreateRequest{ID: "auto-e-f", Script: &proto.ScriptSpec{Run: "true", Dir: "/workspace/automations/a", TimeoutMs: 5000}})
	var resp proto.CreateResponse
	_ = json.Unmarshal(expectFrame(t, c, proto.FrameCreated), &resp)
	if resp.OK || resp.Error != ErrDraining {
		t.Fatalf("draining: %+v", resp)
	}
	_ = proto.WriteFrame(c, proto.FrameStatus, []byte("{}"))
	var st proto.StateNotice
	_ = json.Unmarshal(readUntilFrame(t, c, proto.FrameState), &st)
	if len(st.Features) != 1 || st.Features[0] != proto.FeatureScript {
		t.Fatalf("features while draining: %+v", st)
	}
}
