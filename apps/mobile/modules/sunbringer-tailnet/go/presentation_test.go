package tailnet

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestPresentationAliases(t *testing.T) {
	var tickets presentationTickets
	asset := tickets.issue("/api/assets", "signed.asset")
	stream := tickets.issue("/api/preview-stream", "remote-media-ticket")
	if asset == "" || stream == "" || strings.Contains(asset, "signed") || strings.Contains(stream, "remote-media-ticket") {
		t.Fatal("presentation URL must contain only the local capability")
	}
	if !strings.HasPrefix(asset, "/api/assets/") || tickets.issue("/api/assets", "signed.asset") != asset {
		t.Fatal("a mounted source must retain its URL")
	}
	req := httptest.NewRequest(http.MethodGet, asset+"/a%20clip%2Emp4?download=1", nil)
	req.Header.Set("Range", "bytes=1024-")
	if !tickets.restore(req) || req.URL.RequestURI() != "/api/assets/signed.asset/a%20clip%2Emp4?download=1" || req.Header.Get("Range") != "bytes=1024-" {
		t.Fatal("asset range or escaped path changed")
	}
	req = httptest.NewRequest(http.MethodGet, stream+"/ws?tabId=a&threadId=b", nil)
	if !tickets.restore(req) || req.URL.Path != "/api/preview-stream/ws" || req.URL.Query().Get("wsTicket") != "remote-media-ticket" || req.URL.Query().Get("tabId") != "a" {
		t.Fatal("stream upgrade did not receive its ticket and viewer parameters")
	}
	var replacement presentationTickets
	for _, target := range []string{asset + "/file", stream + "/ws"} {
		if replacement.restore(httptest.NewRequest(http.MethodGet, target, nil)) {
			t.Fatal("a replacement listener accepted a retired capability")
		}
	}
	req = httptest.NewRequest(http.MethodGet, asset+"/images/100%25%20ready.jpg", nil)
	if !tickets.restore(req) || req.URL.Path != "/api/assets/signed.asset/images/100% ready.jpg" {
		t.Fatal("relative HTML dependency or literal percent was lost")
	}
	for _, prefix := range []string{asset, stream} {
		for _, suffix := range []string{"/../auth", "/%2e%2e/ws", "/%5c../ws", "/%252e%252e/ws"} {
			if tickets.restore(httptest.NewRequest(http.MethodGet, prefix+suffix, nil)) {
				t.Fatalf("alias escaped its endpoint through %s", suffix)
			}
		}
	}
}

func TestPresentationResponseDoesNotReturnUpstreamURLs(t *testing.T) {
	request := httptest.NewRequest(http.MethodGet, "/api/assets/signed.asset/movie.mp4", nil)
	request = request.WithContext(context.WithValue(request.Context(), presentationRequestKey{}, true))
	resp := &http.Response{Request: request, Header: http.Header{
		"Content-Location": {request.URL.Path}, "Link": {"<" + request.URL.Path + ">; rel=preload"},
	}}
	if err := restrictRedirect(resp, "127.0.0.1:4321"); err != nil || len(resp.Header) != 0 {
		t.Fatal("alias response retained an upstream resource URL")
	}
	resp.Header.Set("Location", request.URL.Path)
	if err := restrictRedirect(resp, "127.0.0.1:4321"); err == nil {
		t.Fatal("redirect would give the player the upstream credential")
	}
}
