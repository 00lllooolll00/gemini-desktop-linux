package tools

import (
	"bytes"
	"encoding/json"
	"image"
	"image/color"
	"image/png"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func makeTinyTestPNG(t *testing.T) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, 4, 4))
	img.Set(0, 0, color.RGBA{R: 66, G: 133, B: 244, A: 255})
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func TestMcpImageStoreSaveIndexAndPrune(t *testing.T) {
	stateDir := t.TempDir()
	store := newMcpImageStore(stateDir)
	store.maxCount = 2
	store.maxAge = 24 * time.Hour

	pngBytes := makeTinyTestPNG(t)

	rec1, err := store.Save("c_chat123", "matlab", "evaluate_matlab_code", "image/png", pngBytes)
	if err != nil {
		t.Fatalf("save 1 failed: %v", err)
	}
	if rec1.ChatID != "c_chat123" || rec1.Server != "matlab" || rec1.Tool != "evaluate_matlab_code" {
		t.Fatalf("unexpected rec1: %+v", rec1)
	}
	p1 := filepath.Join(store.Dir(), rec1.FileName)
	st1, err := os.Stat(p1)
	if err != nil {
		t.Fatalf("expected cached image on disk: %v", err)
	}
	if st1.Mode().Perm() != 0o600 {
		t.Fatalf("expected 0600 perms on cached image, got %o", st1.Mode().Perm())
	}

	time.Sleep(2 * time.Millisecond)
	rec2, err := store.Save("c_chat123", "matlab", "plot_surface", "image/png", pngBytes)
	if err != nil {
		t.Fatalf("save 2 failed: %v", err)
	}
	time.Sleep(2 * time.Millisecond)
	rec3, err := store.Save("c_chat123", "kicad", "get_board_2d_view", "image/png", pngBytes)
	if err != nil {
		t.Fatalf("save 3 failed: %v", err)
	}

	// maxCount=2 must prune oldest image (rec1) from both index.json and disk.
	if _, err := os.Stat(p1); !os.IsNotExist(err) {
		t.Fatalf("expected oldest image %s to be pruned from disk", rec1.FileName)
	}

	rawIdx, err := os.ReadFile(filepath.Join(store.Dir(), mcpImagesIndexName))
	if err != nil {
		t.Fatalf("read index.json failed: %v", err)
	}
	var idx mcpImageIndexFile
	if err := json.Unmarshal(rawIdx, &idx); err != nil {
		t.Fatalf("unmarshal index.json failed: %v", err)
	}
	if len(idx.Images) != 2 || idx.Images[0].FileName != rec2.FileName || idx.Images[1].FileName != rec3.FileName {
		t.Fatalf("unexpected pruned index: %+v", idx.Images)
	}
}
