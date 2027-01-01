package connector

import (
	"context"
	"io"
	"log"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"gemini-connector/internal/proto"
	"gemini-connector/internal/rpc"
	"gemini-connector/internal/tools"
)

// Exercise the real bidirectional stream, including cancellation while waiting
// for headers or a frame. No account, tool process or upstream access is needed.
func newLifecycleManager(t *testing.T, handle http.HandlerFunc) *SessionManager {
	t.Helper()
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if _, err := rpc.ReadFrame(r.Body); err != nil {
			t.Errorf("read connect: %v", err)
			return
		}
		w.Header().Set("Content-Type", "application/grpc")
		handle(w, r)
	}))
	srv.Config.Protocols = new(http.Protocols)
	srv.Config.Protocols.SetUnencryptedHTTP2(true)
	srv.Start()
	t.Cleanup(srv.Close)
	client, err := rpc.NewClient(rpc.ClientConfig{Endpoint: srv.URL, Insecure: true})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(client.Close)
	return NewSessionManager(SessionManagerConfig{
		Opener:     client.ExecuteRemoteTools,
		DeviceID:   func() string { return "test-device" },
		AuthState:  func() (string, uint64, bool) { return "test-account", 1, true },
		Dispatcher: &tools.Dispatcher{},
		Logger:     log.New(io.Discard, "", 0),
	})
}

func sendLifecycleFrame(t *testing.T, w http.ResponseWriter, msg *proto.ExecuteRemoteToolsResponse) {
	t.Helper()
	data, err := proto.Marshal(msg)
	if err == nil {
		err = rpc.WriteFrame(w, data)
	}
	if err != nil {
		t.Errorf("send frame: %v", err)
		return
	}
	w.(http.Flusher).Flush()
}

func TestSessionTerminalDuringRemovalGrace(t *testing.T) {
	for _, tc := range []struct {
		name string
		msg  *proto.ExecuteRemoteToolsResponse
	}{
		{"complete", &proto.ExecuteRemoteToolsResponse{SessionComplete: &proto.RemoteToolSessionComplete{}}},
		{"no-active", &proto.ExecuteRemoteToolsResponse{ConnectAck: &proto.RemoteToolConnectResponse{Connected: false}}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			release := make(chan struct{})
			sm := newLifecycleManager(t, func(w http.ResponseWriter, r *http.Request) {
				select {
				case <-release:
					sendLifecycleFrame(t, w, tc.msg)
				case <-r.Context().Done():
				}
			})
			sm.removeGrace = 5 * time.Second
			sm.noActiveRetries = 0
			ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
			defer cancel()
			sm.SetDesired(ctx, []string{"gone"})
			sm.SetDesired(ctx, nil)
			close(release)
			sm.Wait()
			if ctx.Err() != nil {
				t.Fatal("session did not exit during grace")
			}
			sm.mu.Lock()
			defer sm.mu.Unlock()
			if len(sm.completed) != 0 || len(sm.failed) != 0 || len(sm.keyGen) != 0 {
				t.Fatalf("retired session still tracked: completed=%v failed=%v generations=%v", sm.completed, sm.failed, sm.keyGen)
			}
		})
	}
}

func TestSessionRegistrationOnlyRetriesUnavailable(t *testing.T) {
	for _, first := range []string{"complete", "no-active"} {
		t.Run(first, func(t *testing.T) {
			var opens atomic.Int32
			sm := newLifecycleManager(t, func(w http.ResponseWriter, r *http.Request) {
				if opens.Add(1) == 1 && first == "no-active" {
					sendLifecycleFrame(t, w, &proto.ExecuteRemoteToolsResponse{ConnectAck: &proto.RemoteToolConnectResponse{Connected: false}})
					return
				}
				sendLifecycleFrame(t, w, &proto.ExecuteRemoteToolsResponse{SessionComplete: &proto.RemoteToolSessionComplete{}})
			})
			sm.noActiveRetries = 0
			ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
			defer cancel()
			sm.SetDesired(ctx, []string{"chat"})
			sm.Wait()
			sm.RetryFailed("registered")
			sm.Reconcile(ctx)
			sm.Wait()
			want := int32(1)
			if first == "no-active" {
				want++
			}
			if ctx.Err() != nil || opens.Load() != want {
				t.Fatalf("opens after registration: got %d, want %d (ctx: %v)", opens.Load(), want, ctx.Err())
			}
		})
	}
}

func TestSessionHandshakeNeedsProgress(t *testing.T) {
	const timeout = 250 * time.Millisecond
	for _, mode := range []string{"no-headers", "unfinished-503", "no-frame", "empty", "metadata", "ack", "tool-first", "complete"} {
		t.Run(mode, func(t *testing.T) {
			t.Parallel()
			sm := newLifecycleManager(t, func(w http.ResponseWriter, r *http.Request) {
				switch mode {
				case "no-headers":
				case "unfinished-503":
					w.WriteHeader(http.StatusServiceUnavailable)
					w.(http.Flusher).Flush()
				case "no-frame":
					w.(http.Flusher).Flush()
				case "empty":
					sendLifecycleFrame(t, w, &proto.ExecuteRemoteToolsResponse{})
				case "complete":
					sendLifecycleFrame(t, w, &proto.ExecuteRemoteToolsResponse{SessionComplete: &proto.RemoteToolSessionComplete{}})
					return
				default:
					sendLifecycleFrame(t, w, &proto.ExecuteRemoteToolsResponse{Metadata: &proto.ResponseMetadata{}, ConversationID: "chat"})
					if mode == "ack" {
						sendLifecycleFrame(t, w, &proto.ExecuteRemoteToolsResponse{ConnectAck: &proto.RemoteToolConnectResponse{Connected: true}})
					} else if mode == "tool-first" {
						sendLifecycleFrame(t, w, &proto.ExecuteRemoteToolsResponse{ToolCall: &proto.ClientFunctionCallArgs{FunctionCalls: []*proto.FunctionCall{{Name: "ListDir", ID: "1"}}}})
						if _, err := rpc.ReadFrame(r.Body); err != nil {
							t.Errorf("read tool result: %v", err)
							return
						}
					}
				}
				if mode == "ack" || mode == "tool-first" {
					// Once the stream is usable a long idle period must not abort it.
					select {
					case <-time.After(2 * timeout):
						sendLifecycleFrame(t, w, &proto.ExecuteRemoteToolsResponse{SessionComplete: &proto.RemoteToolSessionComplete{}})
					case <-r.Context().Done():
					}
					return
				}
				<-r.Context().Done()
			})
			sm.handshakeTimeout = timeout
			ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
			defer cancel()
			done, _, _, err := sm.runSingleStream(ctx, &managedSession{key: "test"}, "dev")
			if mode == "ack" || mode == "tool-first" || mode == "complete" {
				if !done || err != nil {
					t.Fatalf("valid stream failed: done=%v error=%v", done, err)
				}
			} else if ctx.Err() != nil || err == nil || !strings.Contains(err.Error(), "handshake timeout") {
				t.Fatalf("want stream handshake timeout, got %v (parent: %v)", err, ctx.Err())
			}
		})
	}
}

func TestSessionManagerPreservesChatIDsAcrossReconnectAndHandoff(t *testing.T) {
	for _, mode := range []string{"reconnect_all", "handoff_pending", "reopen_fresh"} {
		t.Run(mode, func(t *testing.T) {
			var (
				endMu      sync.Mutex
				endedIDs   []string
				clockMu    sync.Mutex
				fakeNow    = time.Date(2026, 12, 29, 12, 0, 0, 0, time.UTC)
				streamNum  atomic.Int32
				toolDoneCh = make(chan struct{}, 2)
				stream1End = make(chan struct{})
				stream2End = make(chan struct{})
			)

			routingKey := "rk-" + mode
			convID := "conv-" + mode

			srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if _, err := rpc.ReadFrame(r.Body); err != nil {
					return
				}
				n := streamNum.Add(1)
				w.Header().Set("Content-Type", "application/grpc")
				sendLifecycleFrame(t, w, &proto.ExecuteRemoteToolsResponse{
					ConnectAck: &proto.RemoteToolConnectResponse{Connected: true},
				})
				if n == 1 {
					// Record a distinct ConversationID via a tool call on stream 1.
					sendLifecycleFrame(t, w, &proto.ExecuteRemoteToolsResponse{
						ConversationID: convID,
						ToolCall: &proto.ClientFunctionCallArgs{
							FunctionCalls: []*proto.FunctionCall{{Name: "ListDir", ID: "tc-1"}},
						},
					})
					if _, err := rpc.ReadFrame(r.Body); err != nil {
						return
					}
					toolDoneCh <- struct{}{}
					select {
					case <-stream1End:
						sendLifecycleFrame(t, w, &proto.ExecuteRemoteToolsResponse{
							SessionComplete: &proto.RemoteToolSessionComplete{},
						})
					case <-r.Context().Done():
					}
					return
				}
				// Stream 2 receives NO tool calls (no ConversationID) before completing.
				select {
				case <-stream2End:
					sendLifecycleFrame(t, w, &proto.ExecuteRemoteToolsResponse{
						SessionComplete: &proto.RemoteToolSessionComplete{},
					})
				case <-r.Context().Done():
				}
			}))
			srv.Config.Protocols = new(http.Protocols)
			srv.Config.Protocols.SetUnencryptedHTTP2(true)
			srv.Start()
			defer srv.Close()

			client, err := rpc.NewClient(rpc.ClientConfig{Endpoint: srv.URL, Insecure: true})
			if err != nil {
				t.Fatal(err)
			}
			defer client.Close()

			sm := NewSessionManager(SessionManagerConfig{
				Opener:              client.ExecuteRemoteTools,
				DeviceID:            func() string { return "dev-1" },
				AuthState:           func() (string, uint64, bool) { return "acct-1", 1, true },
				Dispatcher:          &tools.Dispatcher{},
				RemoveGrace:         50 * time.Millisecond,
				DetachedIdleTimeout: 5 * time.Minute,
				Now: func() time.Time {
					clockMu.Lock()
					defer clockMu.Unlock()
					return fakeNow
				},
				OnSessionEnd: func(chatID string) {
					endMu.Lock()
					endedIDs = append(endedIDs, chatID)
					endMu.Unlock()
				},
				Logger: log.New(io.Discard, "", 0),
			})

			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()

			sm.SetDesired(ctx, []string{routingKey})
			select {
			case <-toolDoneCh:
			case <-ctx.Done():
				t.Fatal("timed out waiting for stream 1 tool call")
			}

			switch mode {
			case "reconnect_all":
				sm.ReconnectAll("test_reconnect")
			case "handoff_pending":
				sm.SetDesired(ctx, []string{routingKey}) // sameSet marks handoffPending=true
				close(stream1End)
			case "reopen_fresh":
				sm.SetDesired(ctx, nil) // enters detached keepalive
				clockMu.Lock()
				fakeNow = fakeNow.Add(time.Second) // past removeGrace
				clockMu.Unlock()
				sm.SetDesired(ctx, []string{routingKey}) // triggers reopenFresh
			}

			// Wait until replacement stream 2 is opened.
			deadline := time.Now().Add(3 * time.Second)
			for time.Now().Before(deadline) && streamNum.Load() < 2 {
				time.Sleep(10 * time.Millisecond)
			}
			if streamNum.Load() < 2 {
				t.Fatalf("expected stream 2 to open for %s, got %d", mode, streamNum.Load())
			}

			// OnSessionEnd must NOT have fired during transition.
			endMu.Lock()
			midEnds := append([]string(nil), endedIDs...)
			endMu.Unlock()
			if len(midEnds) != 0 {
				t.Fatalf("OnSessionEnd fired prematurely during %s: %v", mode, midEnds)
			}

			// Now let stream 2 truly end via SessionComplete.
			close(stream2End)
			sm.Wait()

			endMu.Lock()
			gotEnds := append([]string(nil), endedIDs...)
			endMu.Unlock()
			if !slices.Contains(gotEnds, routingKey) || !slices.Contains(gotEnds, convID) {
				t.Fatalf("%s: expected OnSessionEnd for both %q and %q, got %v", mode, routingKey, convID, gotEnds)
			}

			sm.mu.Lock()
			rem := len(sm.keyChatIDs)
			sm.mu.Unlock()
			if rem != 0 {
				t.Fatalf("%s: expected keyChatIDs empty after session end, got %d", mode, rem)
			}
		})
	}
}

func TestSessionManagerStaleIdleSameSetReopensFreshStream(t *testing.T) {
	var streamNum atomic.Int32
	stream1Connected := make(chan struct{})
	stream1Canceled := make(chan struct{})
	stream2Connected := make(chan struct{})
	stream2End := make(chan struct{})

	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if _, err := rpc.ReadFrame(r.Body); err != nil {
			return
		}
		n := streamNum.Add(1)
		w.Header().Set("Content-Type", "application/grpc")
		sendLifecycleFrame(t, w, &proto.ExecuteRemoteToolsResponse{
			ConnectAck: &proto.RemoteToolConnectResponse{Connected: true},
		})
		if n == 1 {
			close(stream1Connected)
			<-r.Context().Done()
			close(stream1Canceled)
			return
		}
		close(stream2Connected)
		select {
		case <-stream2End:
			sendLifecycleFrame(t, w, &proto.ExecuteRemoteToolsResponse{
				SessionComplete: &proto.RemoteToolSessionComplete{},
			})
		case <-r.Context().Done():
		}
	}))
	srv.Config.Protocols = new(http.Protocols)
	srv.Config.Protocols.SetUnencryptedHTTP2(true)
	srv.Start()
	defer srv.Close()

	client, err := rpc.NewClient(rpc.ClientConfig{Endpoint: srv.URL, Insecure: true})
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()

	var clockMu sync.Mutex
	fakeNow := time.Date(2026, 12, 30, 14, 15, 0, 0, time.UTC)
	var endCount atomic.Int32

	sm := NewSessionManager(SessionManagerConfig{
		Opener:          client.ExecuteRemoteTools,
		DeviceID:        func() string { return "dev-stale" },
		AuthState:       func() (string, uint64, bool) { return "acct-1", 1, true },
		Dispatcher:      &tools.Dispatcher{},
		StaleIdleReopen: 5 * time.Second,
		Now: func() time.Time {
			clockMu.Lock()
			defer clockMu.Unlock()
			return fakeNow
		},
		OnSessionEnd: func(string) { endCount.Add(1) },
		Logger:       log.New(io.Discard, "", 0),
	})

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	// 1. Open stream 1.
	sm.SetDesired(ctx, []string{"c_stale"})
	select {
	case <-stream1Connected:
	case <-ctx.Done():
		t.Fatal("timed out waiting for stream 1 connect")
	}

	// Wait briefly so ConnectAck processing sets connected/connectedAt.
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		sm.mu.Lock()
		ready := sm.active["c_stale"] != nil && sm.active["c_stale"].connected
		sm.mu.Unlock()
		if ready {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}

	// 2. Duplicate sameSet right after connect (< StaleIdleReopen) must NOT reopen or mark handoffPending.
	sm.SetDesired(ctx, []string{"c_stale"})
	sm.mu.Lock()
	s1 := sm.active["c_stale"]
	hp := s1 != nil && s1.handoffPending
	sm.mu.Unlock()
	if hp {
		t.Fatal("early duplicate sameSet before any tool call must not mark handoffPending")
	}
	if got := streamNum.Load(); got != 1 {
		t.Fatalf("expected still on stream 1, got %d", got)
	}

	// 3. Advance clock past StaleIdleReopen (e.g. 20s idle with 0 tool calls), then sameSet arrives for next turn.
	clockMu.Lock()
	fakeNow = fakeNow.Add(20 * time.Second)
	clockMu.Unlock()
	sm.SetDesired(ctx, []string{"c_stale"})

	select {
	case <-stream2Connected:
	case <-ctx.Done():
		t.Fatal("timed out waiting for fresh stream 2")
	}
	select {
	case <-stream1Canceled:
	case <-ctx.Done():
		t.Fatal("timed out waiting for stale stream 1 cancellation")
	}
	if got := endCount.Load(); got != 0 {
		t.Fatalf("OnSessionEnd fired prematurely on stale idle reopen: %d", got)
	}

	close(stream2End)
	sm.Wait()
	if got := endCount.Load(); got != 1 {
		t.Fatalf("expected OnSessionEnd once after stream 2 completed, got %d", got)
	}
}
