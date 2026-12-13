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
import { readFileSync } from "fs"
import vm from "vm"
import { expect, suite, test } from "vitest"

// The service worker isn't a module, so it's loaded into a context with the
// browser globals it expects. Range handling is worth testing because the
// server build gets it from Go's http.ServeContent, while here it is ours, and
// Safari won't play audio or video without it. The routing decides what is
// available offline, and what must never be intercepted.
interface ServiceWorkerScope {
	sliceRange: (hit: Response, range: string) => Promise<Response | null>
	withAcceptRanges: (hit: Response) => Response
	shellRoute: (request: Request, scope: string) => { kind: string, key: string } | null
	fallbackAvatarResponse: (url: URL) => Response | null
}

const scope = "https://example.invalid/chat/"

function loadServiceWorker(): ServiceWorkerScope {
	const src = readFileSync(`${__dirname}/../../../public/wasmuks-sw.js`, "utf-8")
	const context = {
		self: {
			addEventListener: () => {},
			location: { origin: "https://example.invalid" },
			registration: { scope },
		},
		caches: { open: async () => ({}) },
		BroadcastChannel: class {
			addEventListener() {}
			postMessage() {}
		},
		clients: { claim: () => {} },
		console, URL, Response, Headers, Request, setTimeout, clearTimeout,
	}
	vm.createContext(context)
	vm.runInContext(src, context)
	return context as unknown as ServiceWorkerScope
}

const sw = loadServiceWorker()
const size = 1000
const body = new Uint8Array(size).map((_, i) => i % 256)
const cached = () => new Response(body, { headers: { "Content-Type": "video/mp4" }})

suite("media service worker range requests", () => {
	test("an open-ended range returns the whole file as partial content", async () => {
		const resp = (await sw.sliceRange(cached(), "bytes=0-"))!
		expect(resp.status).toBe(206)
		expect(resp.headers.get("Content-Range")).toBe(`bytes 0-${size - 1}/${size}`)
		expect(resp.headers.get("Content-Length")).toBe(String(size))
		expect(resp.headers.get("Accept-Ranges")).toBe("bytes")
		expect(resp.headers.get("Content-Type")).toBe("video/mp4")
	})

	test("a closed range returns exactly those bytes", async () => {
		const resp = (await sw.sliceRange(cached(), "bytes=100-199"))!
		expect(resp.status).toBe(206)
		expect(resp.headers.get("Content-Range")).toBe(`bytes 100-199/${size}`)
		const got = new Uint8Array(await resp.arrayBuffer())
		expect(got.length).toBe(100)
		expect(got[0]).toBe(100)
		expect(got[99]).toBe(199)
	})

	test("a suffix range counts back from the end", async () => {
		const resp = (await sw.sliceRange(cached(), "bytes=-50"))!
		expect(resp.headers.get("Content-Range")).toBe(`bytes 950-${size - 1}/${size}`)
	})

	test("an end past the file is clamped", async () => {
		const resp = (await sw.sliceRange(cached(), "bytes=900-5000"))!
		expect(resp.headers.get("Content-Range")).toBe(`bytes 900-${size - 1}/${size}`)
	})

	test("a start past the file is rejected with the size", async () => {
		const resp = (await sw.sliceRange(cached(), "bytes=2000-3000"))!
		expect(resp.status).toBe(416)
		expect(resp.headers.get("Content-Range")).toBe(`bytes */${size}`)
	})

	test("a range we don't understand falls through to the whole file", async () => {
		expect(await sw.sliceRange(cached(), "bytes=abc")).toBeNull()
		expect(await sw.sliceRange(cached(), "items=0-1")).toBeNull()
		expect(await sw.sliceRange(cached(), "bytes=-")).toBeNull()
	})

	test("the whole file still says ranges are available", () => {
		const resp = sw.withAcceptRanges(cached())
		expect(resp.status).toBe(200)
		expect(resp.headers.get("Accept-Ranges")).toBe("bytes")
		expect(resp.headers.get("Content-Type")).toBe("video/mp4")
	})
})

suite("service worker routing", () => {
	const route = (path: string, init?: RequestInit) => sw.shellRoute(new Request(scope + path, init), scope)

	test("index.html and client-side routes share one cache entry", () => {
		const index = scope + "index.html"
		expect(route("")).toEqual({ kind: "index", key: index })
		expect(route("index.html")).toEqual({ kind: "index", key: index })
		// Navigations can't be constructed in tests, so the URL forms stand in for them.
	})

	test("hashed assets are cache-first, entry points network-first", () => {
		expect(route("assets/index-abc123.js")?.kind).toBe("asset")
		expect(route("assets/_gomuks-abc123.wasm")?.kind).toBe("asset")
		expect(route("config.json")?.kind).toBe("entry")
		expect(route("manifest.json")?.kind).toBe("entry")
		expect(route("sounds/bright.flac")?.kind).toBe("entry")
		expect(route("_gomuks/codeblock/github.css")?.kind).toBe("entry")
	})

	test("what isn't the app is left to the browser", () => {
		expect(route("wasmuks-sw.js")).toBeNull()
		expect(route("pushmuks-sw.js")).toBeNull()
		expect(route("element-call-embedded/index.html")).toBeNull()
		expect(route("element-call-embedded/")).toBeNull()
		expect(route("config.json", { method: "POST" })).toBeNull()
		expect(sw.shellRoute(new Request("https://example.invalid/other/index.html"), scope)).toBeNull()
	})
})

suite("media service worker fallback avatar", () => {
	const media = (query: string) => new URL(`https://example.invalid/_gomuks/media/hs/abc?${query}`)

	test("an avatar request the worker didn't answer gets the letter avatar, uncached", async () => {
		const resp = sw.fallbackAvatarResponse(media("encrypted=false&fallback=%23005f00%3AS&thumbnail=avatar"))!
		expect(resp.headers.get("Content-Type")).toBe("image/svg+xml")
		expect(resp.headers.get("Cache-Control")).toBe("no-store")
		const svg = await resp.text()
		expect(svg).toContain(`fill="#005f00"`)
		expect(svg).toContain(">S</text>")
	})

	test("the character is escaped and an unexpected color isn't put in the markup", async () => {
		const svg = await sw.fallbackAvatarResponse(media(`fallback=${encodeURIComponent(`red" onload="x:<`)}`))!.text()
		expect(svg).not.toContain("onload")
		expect(svg).toContain(`fill="#808080"`)
		expect(svg).toContain(">&lt;</text>")
	})

	test("media that isn't an avatar gets no fallback", () => {
		expect(sw.fallbackAvatarResponse(media("encrypted=false"))).toBeNull()
	})
})

