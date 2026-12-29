package cua

import (
	"bytes"
	"context"
	"encoding/binary"
	"image"
	"image/color"
	"image/jpeg"
	"io"
	"net"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/godbus/dbus/v5"
	"golang.org/x/sys/unix"
)

func TestWlShmToRGBAAndXKBKeymaps(t *testing.T) {
	// 2x2 XRGB8888 (little-endian B, G, R, X), yInvert=true
	raw := []byte{
		0x11, 0x22, 0x33, 0x00, 0x44, 0x55, 0x66, 0x00, // bottom row after invert
		0xaa, 0xbb, 0xcc, 0x00, 0xdd, 0xee, 0xff, 0x00, // top row after invert
	}
	img, err := wlShmToRGBA(raw, 2, 2, 8, wlShmFormatXRGB8888, true)
	if err != nil {
		t.Fatalf("wlShmToRGBA: %v", err)
	}
	c00 := img.RGBAAt(0, 0)
	if c00.R != 0xcc || c00.G != 0xbb || c00.B != 0xaa || c00.A != 255 {
		t.Fatalf("top-left pixel mismatch: %+v", c00)
	}
	c11 := img.RGBAAt(1, 1)
	if c11.R != 0x66 || c11.G != 0x55 || c11.B != 0x44 || c11.A != 255 {
		t.Fatalf("bottom-right pixel mismatch: %+v", c11)
	}

	km := buildUSXKBKeymap()
	if !strings.Contains(km, "<AD01> = 24;") || !strings.Contains(km, "modifier_map Control") {
		t.Fatalf("unexpected US XKB keymap")
	}
	ukm := buildSingleSymbolXKBKeymap("U4E2D")
	if !strings.Contains(ukm, "[ U4E2D ]") {
		t.Fatalf("unexpected single Unicode XKB keymap: %s", ukm)
	}
}

func TestWaylandWlrWireHandshakeAndScreencopy(t *testing.T) {
	rtDir := t.TempDir()
	sockName := "wl-test-0"
	sockPath := filepath.Join(rtDir, sockName)
	ln, err := net.ListenUnix("unix", &net.UnixAddr{Name: sockPath, Net: "unix"})
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()

	// Mock minimal wlroots compositor answering registry, bind, keymap, screencopy, pointer, keyboard.
	srvErr := make(chan error, 1)
	go func() {
		defer close(srvErr)
		conn, err := ln.AcceptUnix()
		if err != nil {
			srvErr <- err
			return
		}
		defer conn.Close()

		var (
			regID     uint32
			shmID     uint32
			scMgrID   uint32
			topMgrID  uint32
			vpMgrID   uint32
			vpID      uint32
			vkMgrID   uint32
			vkID      uint32
			outID     uint32
			frameID   uint32
			poolFD    = -1
			sawKeymap bool
			sawMotion bool
			sawKey    bool
		)
		defer func() {
			if poolFD >= 0 {
				_ = unix.Close(poolFD)
			}
		}()

		w := &wlWire{conn: conn}
		sendGlobal := func(name uint32, iface string, ver uint32) {
			var p []byte
			p = wlPutUint32(p, name)
			p = wlPutString(p, iface)
			p = wlPutUint32(p, ver)
			_ = w.send(regID, 0, p)
		}
		sendDone := func(cbID uint32) {
			var p []byte
			p = wlPutUint32(p, 1)
			_ = w.send(cbID, 0, p)
		}

		for {
			msg, err := w.recvMsg()
			if err != nil {
				if !sawKeymap || !sawMotion || !sawKey {
					t.Errorf("missing expected wire events: keymap=%v motion=%v key=%v", sawKeymap, sawMotion, sawKey)
				}
				return
			}
			for _, fd := range msg.fds {
				if msg.objID == vkID && msg.opcode == 0 {
					sawKeymap = true
					_ = unix.Close(fd)
				} else if msg.objID == shmID && msg.opcode == 0 {
					if poolFD >= 0 {
						_ = unix.Close(poolFD)
					}
					poolFD = fd
				} else {
					_ = unix.Close(fd)
				}
			}

			switch {
			case msg.objID == 1 && msg.opcode == 1: // get_registry
				regID = binary.LittleEndian.Uint32(msg.body[0:4])
				sendGlobal(1, "wl_seat", 7)
				sendGlobal(2, "wl_shm", 1)
				sendGlobal(3, "wl_output", 3)
				sendGlobal(4, "zwlr_screencopy_manager_v1", 3)
				sendGlobal(5, "zwlr_virtual_pointer_manager_v1", 2)
				sendGlobal(6, "zwp_virtual_keyboard_manager_v1", 1)
				sendGlobal(7, "zwlr_foreign_toplevel_manager_v1", 3)
			case msg.objID == 1 && msg.opcode == 0: // sync
				cbID := binary.LittleEndian.Uint32(msg.body[0:4])
				sendDone(cbID)
			case msg.objID == regID && msg.opcode == 0: // bind
				gname := binary.LittleEndian.Uint32(msg.body[0:4])
				_, off, _ := wlReadString(msg.body, 4)
				newID := binary.LittleEndian.Uint32(msg.body[off+4 : off+8])
				switch gname {
				case 2:
					shmID = newID
				case 3:
					outID = newID
					var m []byte
					m = wlPutUint32(m, 1) // current
					m = wlPutInt32(m, 16)
					m = wlPutInt32(m, 16)
					m = wlPutInt32(m, 60000)
					_ = w.send(outID, 1, m)
				case 4:
					scMgrID = newID
				case 5:
					vpMgrID = newID
				case 6:
					vkMgrID = newID
				case 7:
					topMgrID = newID
					var tp []byte
					tp = wlPutUint32(tp, 999)
					_ = w.send(topMgrID, 0, tp)
					_ = w.send(999, 0, wlPutString(nil, "Mock App Window"))
					_ = w.send(999, 1, wlPutString(nil, "mock-app"))
					var st []byte
					st = wlPutUint32(st, 4)
					st = wlPutUint32(st, wlrToplevelStateActive)
					_ = w.send(999, 4, st)
				}
			case msg.objID == vpMgrID && msg.opcode == 0:
				vpID = binary.LittleEndian.Uint32(msg.body[4:8])
			case msg.objID == vkMgrID && msg.opcode == 0:
				vkID = binary.LittleEndian.Uint32(msg.body[4:8])
			case msg.objID == vpID && msg.opcode == 1:
				sawMotion = true
			case msg.objID == vkID && msg.opcode == 1:
				sawKey = true
			case msg.objID == scMgrID && msg.opcode == 0:
				frameID = binary.LittleEndian.Uint32(msg.body[0:4])
				var bp []byte
				bp = wlPutUint32(bp, wlShmFormatXRGB8888)
				bp = wlPutUint32(bp, 16)
				bp = wlPutUint32(bp, 16)
				bp = wlPutUint32(bp, 64)
				_ = w.send(frameID, 0, bp) // buffer
				_ = w.send(frameID, 6, nil) // buffer_done
			case msg.objID == frameID && msg.opcode == 0: // copy
				if poolFD >= 0 {
					pixels := make([]byte, 16*64)
					for i := 0; i < len(pixels); i += 4 {
						pixels[i] = 0x10   // B
						pixels[i+1] = 0x80 // G
						pixels[i+2] = 0xf0 // R
					}
					_, _ = unix.Pwrite(poolFD, pixels, 0)
				}
				var rp []byte
				rp = wlPutUint32(rp, 0)
				rp = wlPutUint32(rp, 0)
				rp = wlPutUint32(rp, 0)
				_ = w.send(frameID, 2, rp) // ready
			}
		}
	}()

	t.Setenv("XDG_RUNTIME_DIR", rtDir)
	t.Setenv("WAYLAND_DISPLAY", sockName)
	b, err := NewWaylandWlrBackend(BackendConfig{})
	if err != nil {
		t.Fatalf("NewWaylandWlrBackend: %v", err)
	}
	defer b.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()

	shot, err := b.Capture(ctx)
	if err != nil {
		t.Fatalf("Capture: %v", err)
	}
	if shot.Image.Bounds().Dx() != 16 || shot.Image.Bounds().Dy() != 16 {
		t.Fatalf("unexpected shot size: %v", shot.Image.Bounds())
	}
	c := shot.Image.RGBAAt(0, 0)
	if c.R != 0xf0 || c.G != 0x80 || c.B != 0x10 {
		t.Fatalf("pixel mismatch: %+v", c)
	}
	if shot.ActiveApp != "mock-app" || shot.ActiveTitle != "Mock App Window" {
		t.Fatalf("unexpected active window: app=%q title=%q", shot.ActiveApp, shot.ActiveTitle)
	}
	enc, err := EncodeScreenCapture(shot.Image, 1024)
	if err != nil {
		t.Fatalf("EncodeScreenCapture: %v", err)
	}
	if _, err := jpeg.DecodeConfig(bytes.NewReader(enc.JPEG)); err != nil {
		t.Fatalf("invalid JPEG: %v", err)
	}
	if err := b.Move(ctx, 500, 500); err != nil {
		t.Fatalf("Move: %v", err)
	}
	spec, _, _ := LookupKey("a")
	if err := b.KeyEvent(ctx, spec, true, true); err != nil {
		t.Fatalf("KeyEvent: %v", err)
	}
}

func makeSolidJPEG(t *testing.T, w, h int, c color.RGBA) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	for y := range h {
		for x := range w {
			img.SetRGBA(x, y, c)
		}
	}
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, img, &jpeg.Options{Quality: 95}); err != nil {
		t.Fatalf("jpeg.Encode: %v", err)
	}
	return buf.Bytes()
}

func TestWaylandPortalRawJPEGLazyDecode(t *testing.T) {
	b := &WaylandPortalBackend{
		sessionPath: dbus.ObjectPath("/org/freedesktop/portal/desktop/session/test"),
	}
	b.frameCond = sync.NewCond(&b.capMu)

	// Feed a corrupt-payload SOI..EOI frame followed by two valid JPEG frames.
	// Because readJPEGStream does not decode frames eagerly, even the corrupt frame
	// advances lastSeq and is overwritten by the latest valid raw JPEG bytes.
	corruptFrame := []byte{0xff, 0xd8, 0xff, 0xda, 0x00, 0x04, 0x00, 0x00, 0x12, 0x34, 0xff, 0xd9}
	frame1 := makeSolidJPEG(t, 32, 24, color.RGBA{R: 20, G: 40, B: 220, A: 255})
	frame2 := makeSolidJPEG(t, 64, 48, color.RGBA{R: 220, G: 30, B: 40, A: 255})

	pr, pw := io.Pipe()
	b.capMu.Lock()
	b.capRunning = true
	b.capMu.Unlock()

	streamDone := make(chan struct{})
	go func() {
		defer close(streamDone)
		b.readJPEGStream(pr)
	}()

	if _, err := pw.Write(corruptFrame); err != nil {
		t.Fatalf("write corrupt frame: %v", err)
	}
	if _, err := pw.Write(frame1); err != nil {
		t.Fatalf("write frame1: %v", err)
	}
	if _, err := pw.Write(frame2); err != nil {
		t.Fatalf("write frame2: %v", err)
	}
	_ = pw.Close()

	select {
	case <-streamDone:
	case <-time.After(2 * time.Second):
		t.Fatal("readJPEGStream did not exit after pipe EOF")
	}

	b.capMu.Lock()
	gotSeq := b.lastSeq
	gotRaw := b.lastJPEG
	b.capMu.Unlock()
	if gotSeq != 3 {
		t.Fatalf("lastSeq = %d, want 3 (all raw JPEG frames stored without eager decode)", gotSeq)
	}
	if !bytes.Equal(gotRaw, frame2) {
		t.Fatalf("lastJPEG mismatch: got %d bytes, want %d bytes", len(gotRaw), len(frame2))
	}

	// ScreenBounds must derive bounds lazily from JPEG header without full pixel decode.
	bounds, err := b.ScreenBounds(context.Background())
	if err != nil {
		t.Fatalf("ScreenBounds: %v", err)
	}
	if bounds.Dx() != 64 || bounds.Dy() != 48 {
		t.Fatalf("ScreenBounds = %v, want 64x48", bounds)
	}

	// Capture must lazily decode the stored raw JPEG into RGBA.
	capData, err := b.Capture(context.Background())
	if err != nil {
		t.Fatalf("Capture: %v", err)
	}
	if capData.Image == nil || capData.Image.Bounds().Dx() != 64 || capData.Image.Bounds().Dy() != 48 {
		t.Fatalf("unexpected Capture image bounds: %v", capData.Image)
	}
	px := capData.Image.RGBAAt(32, 24)
	if px.R < 180 || px.G > 80 || px.B > 80 {
		t.Fatalf("decoded Capture pixel = %+v, want reddish (from frame2)", px)
	}

	// stopCapturePipe must release the cached raw JPEG slice.
	b.stopCapturePipe()
	b.capMu.Lock()
	cleared := len(b.lastJPEG) == 0
	b.capMu.Unlock()
	if !cleared {
		t.Fatal("expected stopCapturePipe to clear lastJPEG")
	}
}

func TestWaylandPortalTeardownSignalListenerNoLeakOrPanic(t *testing.T) {
	b := &WaylandPortalBackend{}
	b.frameCond = sync.NewCond(&b.capMu)

	sessPath := dbus.ObjectPath("/org/freedesktop/portal/desktop/session/test1")
	b.mu.Lock()
	b.sessionPath = sessPath
	b.startSessionWatcherLocked(sessPath)
	sigCh := b.sigCh
	sigStop := b.sigStop
	b.mu.Unlock()

	// Pre-fill a non-matching signal to verify draining.
	sigCh <- &dbus.Signal{Path: "/other", Name: "org.example.Other"}

	// First teardown should unsubscribe/drain/close sigStop cleanly; second teardown must not panic.
	b.mu.Lock()
	b.teardownSessionLocked()
	b.teardownSessionLocked()
	b.mu.Unlock()

	select {
	case <-sigStop:
	default:
		t.Fatal("expected sigStop to be closed after teardownSessionLocked")
	}
	if len(sigCh) != 0 {
		t.Fatalf("expected sigCh drained, still has %d buffered signals", len(sigCh))
	}

	// Calling Close() repeatedly must also be safe.
	if err := b.Close(); err != nil {
		t.Fatalf("Close #1: %v", err)
	}
	if err := b.Close(); err != nil {
		t.Fatalf("Close #2: %v", err)
	}

	// Verify Session.Closed signal triggers automatic teardown without deadlock or panic.
	b2 := &WaylandPortalBackend{}
	b2.frameCond = sync.NewCond(&b2.capMu)
	sessPath2 := dbus.ObjectPath("/org/freedesktop/portal/desktop/session/test2")
	b2.mu.Lock()
	b2.sessionPath = sessPath2
	b2.startSessionWatcherLocked(sessPath2)
	sigCh2 := b2.sigCh
	sigStop2 := b2.sigStop
	b2.mu.Unlock()

	sigCh2 <- &dbus.Signal{Path: sessPath2, Name: portalSessionIface + ".Closed"}
	select {
	case <-sigStop2:
	case <-time.After(2 * time.Second):
		t.Fatal("watcher goroutine did not teardown session on Session.Closed signal")
	}
	b2.mu.Lock()
	if b2.sessionPath != "" || b2.sigCh != nil || b2.sigStop != nil {
		b2.mu.Unlock()
		t.Fatalf("expected session fields cleared after Session.Closed")
	}
	b2.mu.Unlock()
}
