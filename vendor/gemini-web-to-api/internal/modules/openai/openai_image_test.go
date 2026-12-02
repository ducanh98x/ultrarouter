package openai

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"gemini-web-to-api/internal/commons/configs"
	"gemini-web-to-api/internal/modules/openai/dto"
	"gemini-web-to-api/internal/modules/providers"
	"gemini-web-to-api/internal/server"

	"github.com/gofiber/fiber/v3"
	"go.uber.org/zap"
)

// pngBytes is a tiny stand-in for decoded image bytes.
var pngBytes = []byte{0x89, 'P', 'N', 'G', 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02, 0x03}

func dataURL(mimeType string, data []byte) string {
	return "data:" + mimeType + ";base64," + base64.StdEncoding.EncodeToString(data)
}

// imageGenerationCapture records the options of every generation call and
// replies with one generated image per call.
type imageGenerationCapture struct {
	configs []providers.GenerateConfig
	prompts []string
}

func (c *imageGenerationCapture) generate(_ context.Context, prompt string, opts ...providers.GenerateOption) (*providers.Response, error) {
	cfg := providers.GenerateConfig{}
	for _, opt := range opts {
		opt(&cfg)
	}
	c.configs = append(c.configs, cfg)
	c.prompts = append(c.prompts, prompt)
	return &providers.Response{
		Model:  "gemini-3.6-flash",
		Images: []providers.Image{{URL: "https://example.test/generated.png", Generated: true}},
	}, nil
}

func newImageTestService(t *testing.T, capture *imageGenerationCapture) *OpenAIService {
	t.Helper()
	client := providers.NewVideoTestClient([]providers.ModelInfo{{ID: "gemini-3.6-flash"}}, nil)
	t.Cleanup(func() { _ = client.Close() })
	service := NewOpenAIService(client, zap.NewNop())
	service.generate = capture.generate
	return service
}

// newImageHTTPApp builds the app the way the server does, so the body limit
// under test is the one production uses.
func newImageHTTPApp(t *testing.T, service *OpenAIService) *fiber.App {
	t.Helper()
	app := server.NewGeminiWebToAPI(zap.NewNop(), &configs.Config{})
	NewOpenAIController(service, zap.NewNop()).Register(app.Group("/openai/v1"))
	return app
}

func postImageGeneration(t *testing.T, app *fiber.App, req dto.ImageGenerationRequest) (int, []byte) {
	t.Helper()
	body, err := json.Marshal(req)
	if err != nil {
		t.Fatal(err)
	}
	httpReq := httptest.NewRequest(http.MethodPost, "/openai/v1/images/generations", bytes.NewReader(body))
	httpReq.Header.Set("Content-Type", "application/json")
	resp, err := app.Test(httpReq, fiber.TestConfig{Timeout: 30 * time.Second})
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	respBody, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	return resp.StatusCode, respBody
}

// truncatedBody keeps a failure message short when the body is megabytes.
func truncatedBody(body []byte) string {
	const limit = 300
	if len(body) <= limit {
		return string(body)
	}
	return string(body[:limit]) + "..."
}

func TestCreateImageGenerationForwardsReferenceImages(t *testing.T) {
	capture := &imageGenerationCapture{}
	service := newImageTestService(t, capture)

	resp, err := service.CreateImageGeneration(context.Background(), dto.ImageGenerationRequest{
		Prompt: "A cat wearing a hat",
		Images: []string{dataURL("image/png", pngBytes)},
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(resp.Data) != 1 || resp.Data[0].URL != "https://example.test/generated.png" {
		t.Fatalf("response = %+v", resp)
	}
	if len(capture.configs) != 1 {
		t.Fatalf("generate calls = %d, want 1", len(capture.configs))
	}
	files := capture.configs[0].InputFiles
	if len(files) != 1 {
		t.Fatalf("input files = %d, want 1", len(files))
	}
	file := files[0]
	if file.MimeType != "image/png" {
		t.Errorf("mime type = %q, want image/png", file.MimeType)
	}
	if file.Name != "reference_1.png" {
		t.Errorf("name = %q, want reference_1.png", file.Name)
	}
	if !bytes.Equal(file.Data, pngBytes) {
		t.Errorf("data = %v, want decoded reference bytes", file.Data)
	}
}

func TestCreateImageGenerationWithoutImagesLeavesTextToImageUnchanged(t *testing.T) {
	capture := &imageGenerationCapture{}
	service := newImageTestService(t, capture)

	if _, err := service.CreateImageGeneration(context.Background(), dto.ImageGenerationRequest{
		Prompt: "A cat",
		Size:   "1024x1024",
	}); err != nil {
		t.Fatal(err)
	}
	if len(capture.configs) != 1 {
		t.Fatalf("generate calls = %d, want 1", len(capture.configs))
	}
	if len(capture.configs[0].InputFiles) != 0 {
		t.Fatalf("input files = %d, want none without images", len(capture.configs[0].InputFiles))
	}
	const wantPrompt = "Generate an image from this prompt. Return the generated image, not only a text description.\n\nPrompt: A cat\nRequested size/aspect: 1024x1024"
	if capture.prompts[0] != wantPrompt {
		t.Errorf("prompt = %q, want %q", capture.prompts[0], wantPrompt)
	}
}

func TestCreateImageGenerationReusesReferenceImagesForEveryN(t *testing.T) {
	capture := &imageGenerationCapture{}
	service := newImageTestService(t, capture)

	if _, err := service.CreateImageGeneration(context.Background(), dto.ImageGenerationRequest{
		Prompt: "A cat",
		N:      2,
		Images: []string{dataURL("image/png", pngBytes)},
	}); err != nil {
		t.Fatal(err)
	}
	if len(capture.configs) != 2 {
		t.Fatalf("generate calls = %d, want 2", len(capture.configs))
	}
	for i, cfg := range capture.configs {
		if len(cfg.InputFiles) != 1 {
			t.Fatalf("call %d input files = %d, want 1 (not duplicated per n)", i, len(cfg.InputFiles))
		}
	}
}

func TestCreateImageGenerationRejectsInvalidReferenceImages(t *testing.T) {
	tenMB := make([]byte, 10<<20)
	tests := []struct {
		name   string
		images []string
		want   string
	}{
		{
			name:   "remote URL",
			images: []string{"https://example.com/cat.png"},
			want:   "images must be data URLs",
		},
		{
			name:   "http URL",
			images: []string{"http://example.com/cat.png"},
			want:   "images must be data URLs",
		},
		{
			name:   "non-image data URL",
			images: []string{dataURL("application/pdf", pngBytes)},
			want:   "reference image 1 must have an image/* media type",
		},
		{
			name:   "not base64",
			images: []string{"data:image/png,notbase64"},
			want:   "reference image 1 must be a base64 image data URL",
		},
		{
			name:   "invalid base64",
			images: []string{"data:image/png;base64,@@@"},
			want:   "reference image 1 is not valid base64",
		},
		{
			name:   "empty image",
			images: []string{"data:image/png;base64,"},
			want:   "reference image 1 is empty",
		},
		{
			name: "too many",
			images: []string{
				dataURL("image/png", pngBytes), dataURL("image/png", pngBytes),
				dataURL("image/png", pngBytes), dataURL("image/png", pngBytes),
				dataURL("image/png", pngBytes),
			},
			want: "at most 4 reference images are supported",
		},
		{
			name:   "too large",
			images: []string{dataURL("image/png", append(tenMB, 0))},
			want:   "reference image 1 is larger than 10 MiB",
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			capture := &imageGenerationCapture{}
			service := newImageTestService(t, capture)
			_, err := service.CreateImageGeneration(context.Background(), dto.ImageGenerationRequest{
				Prompt: "A cat",
				Images: tt.images,
			})
			if err == nil || err.Error() != tt.want {
				t.Fatalf("err = %v, want %q", err, tt.want)
			}
			if len(capture.configs) != 0 {
				t.Fatalf("generate called %d times for an invalid request", len(capture.configs))
			}
		})
	}
}

func TestCreateImageGenerationAcceptsReferenceImageBoundaries(t *testing.T) {
	t.Run("exactly four images", func(t *testing.T) {
		capture := &imageGenerationCapture{}
		service := newImageTestService(t, capture)
		images := make([]string, maxReferenceImages)
		for i := range images {
			images[i] = dataURL("image/png", pngBytes)
		}
		if _, err := service.CreateImageGeneration(context.Background(), dto.ImageGenerationRequest{
			Prompt: "A cat",
			Images: images,
		}); err != nil {
			t.Fatal(err)
		}
		if len(capture.configs) != 1 {
			t.Fatalf("generate calls = %d, want 1", len(capture.configs))
		}
		if got := len(capture.configs[0].InputFiles); got != maxReferenceImages {
			t.Fatalf("input files = %d, want %d", got, maxReferenceImages)
		}
	})

	t.Run("exactly ten MiB", func(t *testing.T) {
		capture := &imageGenerationCapture{}
		service := newImageTestService(t, capture)
		image := make([]byte, maxReferenceImageBytes)
		if _, err := service.CreateImageGeneration(context.Background(), dto.ImageGenerationRequest{
			Prompt: "A cat",
			Images: []string{dataURL("image/png", image)},
		}); err != nil {
			t.Fatal(err)
		}
		if len(capture.configs) != 1 {
			t.Fatalf("generate calls = %d, want 1", len(capture.configs))
		}
		files := capture.configs[0].InputFiles
		if len(files) != 1 {
			t.Fatalf("input files = %d, want 1", len(files))
		}
		if got := len(files[0].Data); got != maxReferenceImageBytes {
			t.Fatalf("reference image bytes = %d, want %d", got, maxReferenceImageBytes)
		}
	})
}

func TestImageGenerationRequestDecodesImages(t *testing.T) {
	var req dto.ImageGenerationRequest
	body := `{"prompt":"A cat","images":["` + dataURL("image/png", pngBytes) + `"]}`
	if err := json.Unmarshal([]byte(body), &req); err != nil {
		t.Fatal(err)
	}
	if len(req.Images) != 1 || !strings.HasPrefix(req.Images[0], "data:image/png;base64,") {
		t.Fatalf("images = %v", req.Images)
	}
}

func TestHandleImageGenerationsRemoteReferenceIs400(t *testing.T) {
	capture := &imageGenerationCapture{}
	app := newImageHTTPApp(t, newImageTestService(t, capture))

	status, body := postImageGeneration(t, app, dto.ImageGenerationRequest{
		Prompt: "A cat",
		Images: []string{"https://example.com/cat.png"},
	})
	if status != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400: %s", status, truncatedBody(body))
	}
	if !strings.Contains(string(body), "images must be data URLs") {
		t.Fatalf("body = %s, want the data URL error", truncatedBody(body))
	}
}

func TestHandleImageGenerationsAcceptsBodyAboveDefaultLimit(t *testing.T) {
	capture := &imageGenerationCapture{}
	app := newImageHTTPApp(t, newImageTestService(t, capture))

	// 5 MiB decoded is about 6.7 MiB once base64-encoded: larger than Fiber's
	// default 4 MiB body limit, so the handler only sees it when the server
	// body limit covers reference images.
	image := make([]byte, 5<<20)
	status, body := postImageGeneration(t, app, dto.ImageGenerationRequest{
		Prompt: "A cat",
		Images: []string{dataURL("image/png", image)},
	})
	if status != http.StatusOK {
		t.Fatalf("status = %d, want 200: %s", status, truncatedBody(body))
	}
	if len(capture.configs) != 1 {
		t.Fatalf("generate calls = %d, want 1", len(capture.configs))
	}
	files := capture.configs[0].InputFiles
	if len(files) != 1 {
		t.Fatalf("input files = %d, want 1", len(files))
	}
	if got := len(files[0].Data); got != len(image) {
		t.Fatalf("reference image bytes = %d, want %d", got, len(image))
	}
}

func TestHandleImageGenerationsRejectsReferenceImagesAtHTTP(t *testing.T) {
	small := dataURL("image/png", pngBytes)
	five := []string{small, small, small, small, small}
	oversized := dataURL("image/png", make([]byte, maxReferenceImageBytes+1))
	tests := []struct {
		name   string
		images []string
		want   string
	}{
		{name: "more than four images", images: five, want: "at most 4 reference images are supported"},
		{name: "image above 10 MiB", images: []string{oversized}, want: "reference image 1 is larger than 10 MiB"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			capture := &imageGenerationCapture{}
			app := newImageHTTPApp(t, newImageTestService(t, capture))

			status, body := postImageGeneration(t, app, dto.ImageGenerationRequest{
				Prompt: "A cat",
				Images: tt.images,
			})
			if status != http.StatusBadRequest {
				t.Fatalf("status = %d, want 400: %s", status, truncatedBody(body))
			}
			var resp struct {
				Error struct {
					Message string `json:"message"`
					Type    string `json:"type"`
				} `json:"error"`
			}
			if err := json.Unmarshal(body, &resp); err != nil {
				t.Fatalf("body is not the OpenAI error shape: %s", truncatedBody(body))
			}
			if resp.Error.Type != "invalid_request_error" || resp.Error.Message != tt.want {
				t.Fatalf("error = %+v, want invalid_request_error %q", resp.Error, tt.want)
			}
			if len(capture.configs) != 0 {
				t.Fatalf("generate called %d times for an invalid request", len(capture.configs))
			}
		})
	}
}
