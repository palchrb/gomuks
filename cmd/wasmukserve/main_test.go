// gomuks - A Matrix client written in Go.
// Copyright (C) 2025 Tulir Asokan
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <https://www.gnu.org/licenses/>.
package main

import (
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/fstest"
)

func serve(t *testing.T, files fstest.MapFS, target string, header http.Header) *http.Response {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, target, nil)
	for key, values := range header {
		req.Header[key] = values
	}
	rec := httptest.NewRecorder()
	(&server{files: files}).ServeHTTP(rec, req)
	return rec.Result()
}

// The browser only reuses compiled WebAssembly across page loads when the
// module was instantiated from a stream, and the frontend only takes that
// path when the response says application/wasm. Serving it as a generic
// binary still works, but silently costs every visitor the compile time of a
// 30 MB module on every load, so it is worth a test.
func TestWasmContentType(t *testing.T) {
	files := fstest.MapFS{
		"index.html":                 {Data: []byte("<html></html>")},
		"assets/_gomuks-abc.wasm":    {Data: []byte("\x00asm")},
		"assets/_gomuks-abc.wasm.gz": {Data: []byte("gzipped")},
	}
	for _, accept := range []string{"", "gzip"} {
		resp := serve(t, files, "/assets/_gomuks-abc.wasm", http.Header{"Accept-Encoding": {accept}})
		if got := resp.Header.Get("Content-Type"); got != "application/wasm" {
			t.Errorf("Accept-Encoding %q: Content-Type is %q, want application/wasm", accept, got)
		}
	}
}

func TestCacheHeaders(t *testing.T) {
	files := fstest.MapFS{
		"index.html":          {Data: []byte("<html></html>")},
		"assets/index-abc.js": {Data: []byte("console.log(1)")},
	}
	for target, want := range map[string]string{
		"/":                    "no-cache",
		"/index.html":          "no-cache",
		"/assets/index-abc.js": "public, max-age=31536000, immutable",
	} {
		resp := serve(t, files, target, nil)
		if got := resp.Header.Get("Cache-Control"); got != want {
			t.Errorf("%s: Cache-Control is %q, want %q", target, got, want)
		}
	}
}

// Anything that isn't a file is the single-page app's own routing.
func TestSPAFallback(t *testing.T) {
	files := fstest.MapFS{"index.html": {Data: []byte("<html></html>")}}
	resp := serve(t, files, "/some/room", nil)
	if resp.StatusCode != http.StatusOK {
		t.Errorf("status is %d, want 200", resp.StatusCode)
	}
	if got := resp.Header.Get("Content-Type"); got != "text/html; charset=utf-8" {
		t.Errorf("Content-Type is %q, want html", got)
	}
}

// Both sidecars are built; brotli saves about 30% over gzip on the wasm
// binary, so it has to win when the client takes either.
func TestPrecompressedSidecars(t *testing.T) {
	files := fstest.MapFS{
		"index.html":                 {Data: []byte("<html></html>")},
		"assets/_gomuks-abc.wasm":    {Data: []byte("\x00asm")},
		"assets/_gomuks-abc.wasm.gz": {Data: []byte("gzipped")},
		"assets/_gomuks-abc.wasm.br": {Data: []byte("brotlid")},
		"assets/only-gz.js":          {Data: []byte("plain")},
		"assets/only-gz.js.gz":       {Data: []byte("gzipped")},
	}
	for _, test := range []struct{ target, accept, encoding, body string }{
		{"/assets/_gomuks-abc.wasm", "br, gzip", "br", "brotlid"},
		{"/assets/_gomuks-abc.wasm", "gzip, deflate, br", "br", "brotlid"},
		{"/assets/_gomuks-abc.wasm", "gzip", "gzip", "gzipped"},
		{"/assets/_gomuks-abc.wasm", "", "", "\x00asm"},
		// Brotli accepted but not built for this file: fall back to gzip.
		{"/assets/only-gz.js", "br, gzip", "gzip", "gzipped"},
		// A name that merely starts with the token must not match.
		{"/assets/_gomuks-abc.wasm", "brotli", "", "\x00asm"},
	} {
		resp := serve(t, files, test.target, http.Header{"Accept-Encoding": {test.accept}})
		if got := resp.Header.Get("Content-Encoding"); got != test.encoding {
			t.Errorf("%s with %q: Content-Encoding is %q, want %q",
				test.target, test.accept, got, test.encoding)
		}
		body, _ := io.ReadAll(resp.Body)
		if string(body) != test.body {
			t.Errorf("%s with %q: body is %q, want %q", test.target, test.accept, body, test.body)
		}
		if test.encoding != "" && resp.Header.Get("Vary") != "Accept-Encoding" {
			t.Errorf("%s with %q: Vary is %q", test.target, test.accept, resp.Header.Get("Vary"))
		}
	}
}

// Preference defaults in config.json reach the frontend the way the server
// build's do, as window.gomuksDefaultConfig in index.html, and a change to
// the file shows up on the next load without a restart.
func TestPreferenceDefaultsInIndex(t *testing.T) {
	files := fstest.MapFS{"index.html": {Data: []byte("<head>\n\t<!-- etag placeholder -->\n</head>")}}
	configPath := filepath.Join(t.TempDir(), "config.json")
	srv := &server{files: files, configPath: configPath}
	srv.loadIndex()
	get := func() string {
		rec := httptest.NewRecorder()
		srv.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/", nil))
		body, _ := io.ReadAll(rec.Result().Body)
		return string(body)
	}

	if body := get(); !strings.Contains(body, "window.gomuksDefaultConfig = null") {
		t.Errorf("without a config, index.html should set null defaults:\n%s", body)
	}
	err := os.WriteFile(configPath, []byte(`{"preferences":{"show_membership_events":false,"x":"</script>"},"wasm":{}}`), 0o600)
	if err != nil {
		t.Fatal(err)
	}
	body := get()
	if !strings.Contains(body, `"show_membership_events":false`) {
		t.Errorf("index.html doesn't carry the defaults from config.json:\n%s", body)
	}
	if strings.Count(body, "</script>") != 1 {
		t.Errorf("a value in config.json closed the script element early:\n%s", body)
	}
	if !strings.Contains(body, "gomuks-version-description") {
		t.Errorf("the version meta tag is missing:\n%s", body)
	}
}

// A new build of the embedded frontend has to reach a browser that still has
// the previous index.html in its HTTP cache. The embedded files carry no
// modification time, so revalidation must go by content: an old date (which
// is all an earlier version of this server sent) never gets 304, and the
// ETag changes when the build or config.json does.
func TestIndexRevalidation(t *testing.T) {
	configPath := filepath.Join(t.TempDir(), "config.json")
	if err := os.WriteFile(configPath, []byte(`{"preferences":{}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	get := func(srv *server, header string, value string) *http.Response {
		req := httptest.NewRequest(http.MethodGet, "/", nil)
		if header != "" {
			req.Header.Set(header, value)
		}
		rec := httptest.NewRecorder()
		srv.ServeHTTP(rec, req)
		return rec.Result()
	}
	build := func(marker string) *server {
		files := fstest.MapFS{"index.html": {Data: []byte("<head>\n\t<!-- etag placeholder -->\n</head>" + marker)}}
		srv := &server{files: files, configPath: configPath}
		srv.loadIndex()
		return srv
	}
	oldBuild, newBuild := build("old"), build("new")

	resp := get(newBuild, "If-Modified-Since", "Fri, 18 Sep 2026 09:48:19 GMT")
	if resp.StatusCode != http.StatusOK {
		t.Errorf("If-Modified-Since from an earlier server got %d, want 200", resp.StatusCode)
	}
	if resp.Header.Get("Last-Modified") != "" {
		t.Errorf("index.html has Last-Modified %q, want none", resp.Header.Get("Last-Modified"))
	}
	oldTag := get(oldBuild, "", "").Header.Get("ETag")
	newTag := resp.Header.Get("ETag")
	if newTag == "" || oldTag == newTag {
		t.Fatalf("ETag should differ between builds: old %q, new %q", oldTag, newTag)
	}
	if code := get(newBuild, "If-None-Match", oldTag).StatusCode; code != http.StatusOK {
		t.Errorf("the previous build's ETag got %d, want 200", code)
	}
	if code := get(newBuild, "If-None-Match", newTag).StatusCode; code != http.StatusNotModified {
		t.Errorf("the current ETag got %d, want 304", code)
	}
	if err := os.WriteFile(configPath, []byte(`{"preferences":{"x":1}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if code := get(newBuild, "If-None-Match", newTag).StatusCode; code != http.StatusOK {
		t.Errorf("after editing config.json the old ETag got %d, want 200", code)
	}
}
