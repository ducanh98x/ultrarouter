package server

import (
	"encoding/base64"
	"testing"

	"gemini-web-to-api/internal/commons/configs"

	"go.uber.org/zap"
)

func TestBodyLimitCoversFourReferenceImages(t *testing.T) {
	// Image generation accepts at most four reference images of 10 MiB each,
	// base64-encoded inside one JSON body; the limit must fit all four.
	const (
		images     = 4
		imageBytes = 10 << 20
	)
	needed := images*base64.StdEncoding.EncodedLen(imageBytes) + (1 << 20)

	app := NewGeminiWebToAPI(zap.NewNop(), &configs.Config{})
	if got := app.Config().BodyLimit; got < needed {
		t.Fatalf("BodyLimit = %d, want >= %d for %d images of 10 MiB", got, needed, images)
	}
}
