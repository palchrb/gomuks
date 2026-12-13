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
/// <reference types="golang-wasm-exec" />
import initGomuksWasm from "./_gomuks.wasm?init"
import "./go_wasm_exec.js"
import initSqlite from "./sqlite_bridge.ts"

interface MediaResponse {
	buffer: Uint8Array<ArrayBuffer>
	contentType: string
	contentDisposition: string
	// The sandbox policy the server build sets on media responses.
	csp?: string
	// Set on a fallback avatar served because the download failed: the epoch
	// milliseconds at which another attempt is allowed.
	retryAfter?: number
}

declare global {
	interface Window {
		wasmuksPickleKey: Uint8Array
		// Called by the Go backend once meowDownloadMedia can be used.
		wasmuksMediaReady?: () => void
		meowDownloadMedia: (
			path: string,
			query: string,
			callbacks: {
				resolve: (data: MediaResponse) => void,
				reject: () => void
			},
		) => void
	}
}

const MEDIA_CACHE_NAME = "wasmuks-media-v1"
// Must match the name in public/wasmuks-sw.js.
const RETRY_AFTER_HEADER = "X-Gomuks-Retry-After"

// Cache key for a media URL: the path plus the thumbnail parameter, so the
// thumbnail and the full image are separate entries but other parameters
// (encryption flag, fallback avatar text) don't cause duplicates. Must match
// mediaCacheKey in public/wasmuks-sw.js.
export function mediaCacheKey(url: URL): string {
	const key = new URL(url.href)
	const thumbnail = key.searchParams.get("thumbnail")
	key.search = thumbnail ? `?thumbnail=${encodeURIComponent(thumbnail)}` : ""
	return key.href
}

// The service worker asks for media over a BroadcastChannel, which doesn't
// keep messages for a listener that isn't there yet. Requests are taken once
// the Go backend can download (it calls wasmuksMediaReady), and held until
// then. "ready" tells the service worker to send again what it is still
// waiting for: after a reload, those went to the previous worker, which took
// its downloads with it.
async function setupMediaChannel() {
	const bc = new BroadcastChannel("wasmuks-media-download")
	const download = async (url: string) => {
		const parsedURL = new URL(url)
		const cacheKey = mediaCacheKey(parsedURL)
		// Opened per request: logout deletes the cache (see clearAndReload
		// in sqlite_bridge.ts), and a handle from before that would keep writing into
		// the deleted one, which the service worker can never read.
		const cache = await caches.open(MEDIA_CACHE_NAME)
		try {
			const result = await new Promise<MediaResponse>((resolve, reject) => {
				self.meowDownloadMedia(parsedURL.pathname, parsedURL.search, { resolve, reject })
			})
			const headers: Record<string, string> = {
				"Content-Type": result.contentType,
			}
			if (result.contentDisposition) {
				headers["Content-Disposition"] = result.contentDisposition
			}
			if (result.csp) {
				// Media is served from the same origin as the app, which is
				// where the database and the pickle key live, so an HTML or
				// SVG attachment must not be allowed to run anything. The
				// server build sets the same policy on every media response.
				headers["Content-Security-Policy"] = result.csp
			}
			if (result.retryAfter) {
				// A fallback avatar served because the download failed. The
				// Cache API has no expiry, so the service worker checks this
				// and asks again once the backoff is over, which is what the
				// server build gets from a Cache-Control max-age.
				headers[RETRY_AFTER_HEADER] = String(result.retryAfter)
			}
			await cache.put(cacheKey, new Response(result.buffer, { status: 200, headers }))
			bc.postMessage({ type: "response", url })
		} catch (err) {
			// Deliberately not cached. A failure used to be stored as a 500,
			// which the service worker then served forever: one slow or
			// interrupted download and that image was broken until the cache
			// was cleared. The service worker returns its own error when it
			// finds nothing, and retries the next time the image is needed.
			console.error("Error handling media download request:", err)
			await cache.delete(cacheKey)
			bc.postMessage({ type: "response", url, failed: true })
		}
	}
	let ready = false
	const early = new Set<string>()
	// The same URL can come in twice: held here and sent again on "ready".
	const inFlight = new Set<string>()
	const handle = (url: string) => {
		if (inFlight.has(url)) {
			return
		}
		inFlight.add(url)
		download(url).finally(() => inFlight.delete(url))
	}
	self.wasmuksMediaReady = () => {
		ready = true
		for (const url of early) {
			handle(url)
		}
		early.clear()
		bc.postMessage({ type: "ready" })
	}
	bc.addEventListener("message", evt => {
		if (evt.data.type !== "request") {
			return
		} else if (ready) {
			handle(evt.data.url)
		} else {
			early.add(evt.data.url)
		}
	})
}

const KV_DB_NAME = "gomuks-wasm"
const KV_STORE = "kv"
const PICKLE_KEY = "pickle_key"

function openKV(): Promise<IDBDatabase> {
	return new Promise((resolve, reject) => {
		const req = indexedDB.open(KV_DB_NAME, 1)
		req.onupgradeneeded = () => req.result.createObjectStore(KV_STORE)
		req.onsuccess = () => resolve(req.result)
		req.onerror = () => reject(req.error)
	})
}

function kvGet(db: IDBDatabase, key: string): Promise<unknown> {
	return new Promise((resolve, reject) => {
		const req = db.transaction(KV_STORE, "readonly").objectStore(KV_STORE).get(key)
		req.onsuccess = () => resolve(req.result)
		req.onerror = () => reject(req.error)
	})
}

const PICKLE_KEY_FILE = "pickle.key"

// The key lives in OPFS next to the database (outside the SAH pool's own
// directory, so PoolUtil.wipeFiles() on logout doesn't remove it), so the
// two are always evicted or cleared together. Older installs kept it in
// IndexedDB; that copy is migrated on first start.
async function readOPFSFile(name: string): Promise<Uint8Array | null> {
	const root = await navigator.storage.getDirectory()
	try {
		const handle = await root.getFileHandle(name)
		return new Uint8Array(await (await handle.getFile()).arrayBuffer())
	} catch {
		return null
	}
}

// Only in the worker lib types, which this project doesn't include.
interface SyncAccessHandle {
	truncate(size: number): void
	write(buffer: Uint8Array, options?: { at?: number }): number
	flush(): void
	close(): void
}

async function writeOPFSFile(name: string, data: Uint8Array): Promise<void> {
	const root = await navigator.storage.getDirectory()
	const handle = await root.getFileHandle(name, { create: true })
	// Sync access handles work in every browser's workers; createWritable doesn't in Safari.
	const access = await (handle as unknown as { createSyncAccessHandle(): Promise<SyncAccessHandle> })
		.createSyncAccessHandle()
	try {
		access.truncate(0)
		access.write(data, { at: 0 })
		access.flush()
	} finally {
		access.close()
	}
}

async function kvDelete(db: IDBDatabase, key: string): Promise<void> {
	return new Promise((resolve, reject) => {
		const txn = db.transaction(KV_STORE, "readwrite")
		txn.objectStore(KV_STORE).delete(key)
		txn.oncomplete = () => resolve()
		txn.onerror = () => reject(txn.error)
	})
}

// The olm/megolm state in the database is pickled with a key. Use a random
// per-installation key instead of a constant. Databases created before this
// existed were pickled with "meow"; keep using that for them, since mautrix
// has no way to re-pickle.
async function loadPickleKey(): Promise<Uint8Array> {
	const existing = await readOPFSFile(PICKLE_KEY_FILE)
	if (existing && existing.length > 0) {
		return existing
	}
	let key: Uint8Array | null = null
	try {
		const db = await openKV()
		try {
			const legacy = await kvGet(db, PICKLE_KEY)
			if (legacy instanceof Uint8Array && legacy.length > 0) {
				key = legacy
				await writeOPFSFile(PICKLE_KEY_FILE, key)
				await kvDelete(db, PICKLE_KEY)
				console.info("Moved pickle key from IndexedDB to OPFS")
			}
		} finally {
			db.close()
		}
	} catch (err) {
		console.warn("Failed to check IndexedDB for a legacy pickle key", err)
	}
	if (!key) {
		const legacyDB = self.sqlite3.PoolUtil?.getFileNames().includes("/gomuks.db")
		key = legacyDB ? new TextEncoder().encode("meow") : crypto.getRandomValues(new Uint8Array(32))
		await writeOPFSFile(PICKLE_KEY_FILE, key)
		console.info(legacyDB ? "Using legacy pickle key for existing database" : "Generated new pickle key")
	}
	return key
}

// The last lines the backend logged, so that "Go process exited" can say
// what happened. On a phone there is no console to read it from, and the
// message is all there is. Go's own stderr (panics, runtime fatals) goes
// through fs.writeSync in go_wasm_exec.js, which this build otherwise drops;
// the log writer calls console methods.
const RECENT_LOG_LINES = 40
const recentLogs: string[] = []
function rememberLog(line: string) {
	recentLogs.push(line.length > 400 ? line.slice(0, 400) + "…" : line)
	if (recentLogs.length > RECENT_LOG_LINES) {
		recentLogs.shift()
	}
}
function captureLogs() {
	for (const level of ["log", "info", "warn", "error"] as const) {
		const original = console[level].bind(console)
		console[level] = (...args: unknown[]) => {
			rememberLog(`${level}: ${args.map(arg => {
				if (typeof arg === "string") {
					return arg
				}
				try {
					return JSON.stringify(arg)
				} catch {
					return String(arg)
				}
			}).join(" ")}`)
			original(...args)
		}
	}
	const fs = (globalThis as unknown as { fs: { writeSync: (fd: number, buf: Uint8Array) => number } }).fs
	const decoder = new TextDecoder()
	let pending = ""
	fs.writeSync = (_fd: number, buf: Uint8Array) => {
		pending += decoder.decode(buf)
		let nl
		while ((nl = pending.indexOf("\n")) !== -1) {
			const line = pending.slice(0, nl)
			pending = pending.slice(nl + 1)
			rememberLog(`stderr: ${line}`)
			console.error(line)
		}
		return buf.length
	}
}

let startupStage = "starting"

;(async () => {
	captureLogs()
	const go = new Go()
	let exitCode: number | undefined
	go.exit = (code: number) => {
		exitCode = code
	}
	startupStage = "opening SQLite"
	await initSqlite()
	startupStage = "loading the pickle key"
	self.wasmuksPickleKey = await loadPickleKey()
	startupStage = "compiling the wasm backend"
	const compileStart = performance.now()
	const instance = await initGomuksWasm(go.importObject)
	const memory = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory
	console.info(
		`wasm compile+instantiate: ${(performance.now() - compileStart).toFixed(0)} ms`,
		memory ? `(worker JS heap ${(memory.usedJSHeapSize / 1048576).toFixed(0)} MB)` : "",
	)
	startupStage = "setting up the media channel"
	await setupMediaChannel()
	startupStage = "running the Go backend"
	await go.run(instance)
	// Panics and fatal logs are the last thing written, so the tail is
	// what matters. Skip the stack trace lines of a panic.
	const tail = recentLogs
		.filter(line => !/^stderr: (goroutine \d|\s|\S+\.go:\d|[\w./]+\(|\[originating from)/.test(line))
		.slice(-8)
	self.postMessage({
		command: "wasm-connection",
		data: {
			connected: false,
			reconnecting: false,
			error: `Go process exited (code ${exitCode ?? "?"}). Last log lines:\n${tail.join("\n")}`,
		},
	})
})().catch(err => {
	console.error("Fatal error in wasm worker:", err)
	let error = `${err} (while ${startupStage})`
	if (/GetDirectory|SecurityError|OPFS|SAH pool/i.test(error)) {
		error = "The browser refused access to its origin private file system, which gomuks needs for its"
			+ " database. This happens in private windows and when another tab already holds the database."
			+ ` (${error})`
	} else {
		// Shown on screen, so a phone without developer tools still tells
		// where it broke.
		const stack = (err as Error)?.stack?.split("\n").slice(0, 12).join("\n")
		const tail = recentLogs.slice(-6)
		error += `${stack ? `\n\nStack:\n${stack}` : ""}${tail.length ? `\n\nLast log lines:\n${tail.join("\n")}` : ""}`
	}
	self.postMessage({
		command: "wasm-connection",
		data: {
			connected: false,
			reconnecting: false,
			error,
		},
	})
})
