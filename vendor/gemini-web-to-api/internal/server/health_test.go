package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/gofiber/fiber/v3"
)

func TestHealthAdvertisesInputImages(t *testing.T) {
	app := fiber.New()
	app.Get("/health", HealthCheck)

	response, err := app.Test(httptest.NewRequest(http.MethodGet, "/health", nil))
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()

	var body struct {
		Status       string          `json:"status"`
		Capabilities map[string]bool `json:"capabilities"`
	}
	if err := json.NewDecoder(response.Body).Decode(&body); err != nil {
		t.Fatal(err)
	}
	if response.StatusCode != http.StatusOK || body.Status != "ok" {
		t.Fatalf("status = %d, body = %+v", response.StatusCode, body)
	}
	if !body.Capabilities["inputImages"] {
		t.Fatalf("capabilities = %v, want inputImages true", body.Capabilities)
	}
}
