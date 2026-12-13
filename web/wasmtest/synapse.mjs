// Logged-in test of the wasm build against a real homeserver: login, live
// sync, sending, catch-up after a restart (including a room with more new
// messages than the sync timeline limit), room avatars (one not cached yet
// when the app starts, one that isn't an image), and logout.
//
// Needs a Synapse with registration_shared_secret set; fresh users are
// registered for every run:
//   HS_URL=http://127.0.0.1:8008 REG_SECRET=... node synapse.mjs [path/to/web/dist]
import crypto from "node:crypto"
import zlib from "node:zlib"
import http from "node:http"
import fs from "node:fs"
import path from "node:path"
import { launchChromium } from "./browser.js"

const HS = process.env.HS_URL ?? "http://127.0.0.1:8008"
const REG_SECRET = process.env.REG_SECRET
if (!REG_SECRET) {
	console.error("REG_SECRET (the homeserver's registration_shared_secret) is required")
	process.exit(2)
}
const BIG = Number(process.env.BIG_BACKLOG ?? 150)
const root = path.resolve(process.argv[2] ?? "../dist")

const types = {
	".html": "text/html", ".js": "text/javascript", ".wasm": "application/wasm", ".json": "application/json",
	".css": "text/css", ".png": "image/png", ".svg": "image/svg+xml",
}
const server = http.createServer((req, res) => {
	const url = new URL(req.url, "http://x")
	const file = path.join(root, url.pathname === "/" ? "index.html" : url.pathname)
	if (!file.startsWith(root) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
		res.writeHead(404)
		res.end("not found")
		return
	}
	res.writeHead(200, { "Content-Type": types[path.extname(file)] ?? "application/octet-stream" })
	fs.createReadStream(file).pipe(res)
})
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))
const baseURL = `http://127.0.0.1:${server.address().port}`

// The app talks to the homeserver through this proxy, which can hold back
// downloads of chosen media, like a homeserver fetching it from a slow
// remote server.
const slowMedia = new Set()
const slowRequests = []
const SLOW_MS = 8000
const proxy = http.createServer(async (req, res) => {
	const slow = [...slowMedia].find(mediaID => req.url.includes(mediaID))
	if (slow && req.method === "GET") {
		slowRequests.push(slow)
		await sleep(SLOW_MS)
	}
	const upstream = http.request(new URL(req.url, HS), { method: req.method, headers: req.headers }, upRes => {
		res.writeHead(upRes.statusCode, upRes.headers)
		upRes.pipe(res)
	})
	upstream.on("error", () => {
		res.writeHead(502)
		res.end()
	})
	req.pipe(upstream)
})
await new Promise(resolve => proxy.listen(0, "127.0.0.1", resolve))
const proxyURL = `http://127.0.0.1:${proxy.address().port}`

const failures = []
const check = (cond, msg) => {
	console.log(`${cond ? "ok  " : "FAIL"} ${msg}`)
	if (!cond) {
		failures.push(msg)
	}
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

// --- Plain client-server API helpers for the second user ---
async function api(token, method, endpoint, body) {
	const resp = await fetch(`${HS}/_matrix/client/v3${endpoint}`, {
		method,
		headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
		body: body ? JSON.stringify(body) : undefined,
	})
	const data = await resp.json()
	if (!resp.ok) {
		throw new Error(`${method} ${endpoint}: ${resp.status} ${JSON.stringify(data)}`)
	}
	return data
}
const login = (user, password) => api(null, "POST", "/login", {
	type: "m.login.password", identifier: { type: "m.id.user", user }, password,
}).then(r => r.access_token)
let txn = 0
const send = (token, room, body) =>
	api(token, "PUT", `/rooms/${encodeURIComponent(room)}/send/m.room.message/t${Date.now()}-${txn++}`, {
		msgtype: "m.text", body,
	})

// A 16x16 solid PNG, built here so the test needs no image file.
function makePNG() {
	const crcTable = Array.from({ length: 256 }, (_, n) => {
		let c = n
		for (let k = 0; k < 8; k++) {
			c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
		}
		return c >>> 0
	})
	const crc = buf => {
		let c = 0xffffffff
		for (const b of buf) {
			c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8)
		}
		return (c ^ 0xffffffff) >>> 0
	}
	const chunk = (type, data) => {
		const len = Buffer.alloc(4)
		len.writeUInt32BE(data.length)
		const body = Buffer.concat([Buffer.from(type), data])
		const sum = Buffer.alloc(4)
		sum.writeUInt32BE(crc(body))
		return Buffer.concat([len, body, sum])
	}
	const size = 16
	const ihdr = Buffer.alloc(13)
	ihdr.writeUInt32BE(size, 0)
	ihdr.writeUInt32BE(size, 4)
	ihdr.set([8, 2, 0, 0, 0], 8)
	const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(size * 3, 0x40)])
	const pixels = zlib.deflateSync(Buffer.concat(Array(size).fill(row)))
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		chunk("IHDR", ihdr), chunk("IDAT", pixels), chunk("IEND", Buffer.alloc(0)),
	])
}
// Two 64x64 frames, red then blue. Go's image/webp can read its size but not
// the frames.
const ANIMATED_WEBP = Buffer.from("UklGRv4AAABXRUJQVlA4WAoAAAACAAAAPwAAPwAAQU5JTQYAAAAAAAAAAABBTk1GagAAAAAAAAAAAD8AAD8AACwBAAJWUDggUgAAALAEAJ0BKkAAQAA+bTaZSSQjIqEiCACADYlpBigH7/idAAhXstlWJj2n15tXQAAA/u8pR/+tTIx9ZD//9g7/9B3/6Dv9qv443wl99Qec/bQgAABBTk1GYAAAAAAAAAAAAD8AAD8AACwBAABWUDggSAAAAJQDAJ0BKkAAQAA+bTKSSQIgAADYlpBigAAnQlfU6eq/N69+btAA/vRRH//7B3//oO//9B3+1X/1VT1+N3AB7OY1L5sSUkIQAA==", "base64")
async function setRoomAvatar(token, room, body = makePNG(), contentType = "image/png", uploadOnly = false) {
	const resp = await fetch(`${HS}/_matrix/media/v3/upload?filename=avatar`, {
		method: "POST",
		headers: { "Content-Type": contentType, Authorization: `Bearer ${token}` },
		body,
	})
	const { content_uri: mxc } = await resp.json()
	if (!resp.ok || !mxc) {
		throw new Error(`avatar upload failed: ${resp.status}`)
	}
	if (uploadOnly) {
		return { mxc, mediaID: mxc.split("/").pop() }
	}
	await api(token, "PUT", `/rooms/${encodeURIComponent(room)}/state/m.room.avatar/`, { url: mxc })
	return mxc
}

const runID = Date.now().toString(36)
async function register(localpart, password) {
	const { nonce } = await fetch(`${HS}/_synapse/admin/v1/register`).then(r => r.json())
	const mac = crypto.createHmac("sha1", REG_SECRET)
		.update(`${nonce}\0${localpart}\0${password}\0notadmin`).digest("hex")
	const resp = await fetch(`${HS}/_synapse/admin/v1/register`, {
		method: "POST", headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ nonce, username: localpart, password, admin: false, mac }),
	})
	const data = await resp.json()
	if (!resp.ok) {
		throw new Error(`register ${localpart}: ${JSON.stringify(data)}`)
	}
	return data.user_id
}
const PASS1 = "pw-1", PASS2 = "pw-2"
const USER1 = await register(`alice-${runID}`, PASS1)
const USER2 = await register(`bob-${runID}`, PASS2)
const bob = await login(USER2, PASS2)
const mkRoom = name => api(bob, "POST", "/createRoom", { name: `${name} ${runID}`, invite: [USER1], preset: "private_chat" })
	.then(r => r.room_id)
const small = await mkRoom("Small")
const big = await mkRoom("Big")
const untyped = await mkRoom("Untyped avatar")
const animated = await mkRoom("Animated avatar")
const slowRoom = await mkRoom("Slow avatar")
const allRooms = [small, big, untyped, animated, slowRoom]
for (let i = 1; i <= 3; i++) {
	await send(bob, small, `before login ${i}`)
}

// --- Browser ---
const browser = await launchChromium()
const context = await browser.newContext()
const logs = []
const attach = page => {
	page.on("console", msg => {
		const text = msg.text()
		if (!/Sync response received|Processed sync response/.test(text)) {
			logs.push(`[${msg.type()}] ${text}`)
			return
		}
		// The text preview stops after five fields; get the whole object.
		const idx = logs.push(`[${msg.type()}] ${text}`) - 1
		Promise.all(msg.args().map(arg => arg.jsonValue().catch(() => null))).then(vals => {
			logs[idx] = `[${msg.type()}] ${vals.map(v => typeof v === "string" ? v : JSON.stringify(v)).join(" ")}`
		})
	})
	page.on("pageerror", err => logs.push(`[pageerror] ${err}`))
}
const roomState = (page, roomID) => page.evaluate(id => {
	const entry = window.client?.store.roomListEntries.get(id)
	return entry ? {
		unread: entry.unread_messages, notif: entry.unread_notifications, preview: entry.preview_event?.content?.body,
	} : null
}, roomID)
const waitFor = async (fn, timeout, what) => {
	const start = Date.now()
	while (Date.now() - start < timeout) {
		const val = await fn().catch(() => null)
		if (val) {
			return Date.now() - start
		}
		await sleep(100)
	}
	console.log(logs.slice(-40).join("\n"))
	await page.screenshot({ path: process.env.SHOT ?? "/tmp/synapse-fail.png" }).catch(() => {})
	throw new Error(`timed out waiting for ${what}`)
}

let page = await context.newPage()
attach(page)
let recoveryKey = null
async function loginAndVerify() {
	await page.waitForSelector("#mxlogin-username", { timeout: 60000 })
	await page.fill("#mxlogin-username", USER1)
	await page.fill("#mxlogin-homeserver-url", proxyURL)
	await page.fill("#mxlogin-password", PASS1)
	await page.click("button[type=submit]")
	if (!recoveryKey) {
		await page.getByRole("button", { name: "Set up encryption" }).click({ timeout: 60000 })
		await page.waitForSelector("#mxlogin-recoverykey")
		recoveryKey = await page.inputValue("#mxlogin-recoverykey")
		await page.getByRole("button", { name: "Confirm setup" }).click({ timeout: 15000 })
	} else {
		await page.fill("input[placeholder='Recovery key or passphrase']", recoveryKey, { timeout: 60000 })
		await page.getByRole("button", { name: "Verify" }).click()
	}
}
await page.goto(baseURL)
await loginAndVerify()
// Invites show up first; accept them through the RPC like the UI does.
await waitFor(() => page.evaluate(ids => ids.every(id => window.client?.store.inviteRooms.has(id)), allRooms),
	60000, "invites")
await page.evaluate(ids => Promise.all(ids.map(id => window.client.rpc.joinRoom(id))), allRooms)
await waitFor(() => page.evaluate(ids => ids.every(id => window.client.store.rooms.has(id) &&
	!window.client.store.inviteRooms.has(id)), allRooms), 30000, "joined rooms")
check(true, "logged in and joined the rooms")

// Live sync.
await send(bob, small, "live message")
const liveMS = await waitFor(async () => (await roomState(page, small))?.preview === "live message", 30000, "live message")
check(true, `live message arrived in ${liveMS} ms`)
const s1 = await roomState(page, small)
check(s1.unread === 1, `unread after join + 1 live message is 1 (got ${s1.unread})`)

// Send from the browser and see it on the server.
await page.evaluate(id => window.client.sendMessage({ room_id: id, text: "hello from wasmuks", mentions: { user_ids: [], room: false } }), small)
await waitFor(async () => {
	const msgs = await api(bob, "GET", `/rooms/${encodeURIComponent(small)}/messages?dir=b&limit=5`)
	return msgs.chunk.some(evt => evt.content?.body === "hello from wasmuks")
}, 30000, "own message on server")
check(true, "message sent from wasmuks reached the server")
await sleep(1000)
const s2 = await roomState(page, small)
check(s2.unread === 0, `own message clears unread (got ${s2.unread})`)

// A room avatar the app has in its saved room list but not in its media
// cache has to be downloaded again after a restart, through the service
// worker and the wasm worker, and not come out as a broken image.
// An avatar that can't be decoded gets the fallback avatar, the same as the
// server build gives it, not the file itself in an <img> (a broken image).
const roomAvatar = (page, mediaID) => page.evaluate(async mediaID => {
	const img = [...document.querySelectorAll("img.room-avatar")].find(el => el.src.includes(mediaID))
	if (!img?.complete || !img.naturalWidth) {
		return null
	}
	const resp = await fetch(img.src)
	return resp.ok ? resp.headers.get("Content-Type") : null
}, mediaID)
const avatarID = (await setRoomAvatar(bob, small)).split("/").pop()
const avatarImage = page => roomAvatar(page, avatarID)
const brokenID = (await setRoomAvatar(bob, big, Buffer.from("this is not an image"))).split("/").pop()
await waitFor(() => avatarImage(page), 30000, "room avatar before the restart")
const brokenMS = await waitFor(() => roomAvatar(page, brokenID), 30000, "undecodable room avatar").catch(() => null)
const brokenType = await roomAvatar(page, brokenID).catch(() => null)
check(brokenMS !== null && brokenType?.includes("svg"),
	`undecodable room avatar shows the fallback avatar (${brokenType ?? "broken image"})`)
// The server build works out the type of an avatar stored without one, and
// decodes animated WebP with libwebp; both have to show the real image here.
const avatarCases = [
	["PNG stored as application/octet-stream", untyped, makePNG(), "application/octet-stream"],
	["animated WebP", animated, ANIMATED_WEBP, "image/webp"],
]
for (const [what, room, body, type] of avatarCases) {
	const mediaID = (await setRoomAvatar(bob, room, body, type)).split("/").pop()
	await waitFor(() => roomAvatar(page, mediaID), 30000, what).catch(() => null)
	const got = await roomAvatar(page, mediaID).catch(() => null)
	check(got && !got.includes("svg"), `${what} as a room avatar shows the image (${got ?? "broken image"})`)
}
// Give the room list time to reach IndexedDB, then forget the media. For the
// undecodable avatar, leave what an older version stored for it: the file
// itself, with a Content-Disposition, which must be replaced.
await sleep(3000)
await page.evaluate(async mediaID => {
	await caches.delete("wasmuks-media-v1")
	const img = [...document.querySelectorAll("img.room-avatar")].find(el => el.src.includes(mediaID))
	const key = new URL(img.src)
	key.search = "?thumbnail=avatar"
	const cache = await caches.open("wasmuks-media-v1")
	await cache.put(key.href, new Response("this is not an image", {
		headers: { "Content-Type": "image/png", "Content-Disposition": "inline; filename=avatar.png" },
	}))
}, brokenID)

// Reloading while an avatar is being downloaded: the download goes away with
// the old page's worker, and the new page asks for the same avatar. That used
// to wait for the old download until the service worker gave up after 90
// seconds, and showed a broken image.
const slowUpload = await setRoomAvatar(bob, slowRoom, makePNG(), "image/png", true)
slowMedia.add(slowUpload.mediaID)
await api(bob, "PUT", `/rooms/${encodeURIComponent(slowRoom)}/state/m.room.avatar/`, { url: slowUpload.mxc })
await waitFor(async () => slowRequests.length > 0, 30000, "the slow avatar download to start")
await page.reload()
const slowMS = await waitFor(() => roomAvatar(page, slowUpload.mediaID), 40000, "avatar after reloading during its download")
	.catch(() => null)
const slowType = await roomAvatar(page, slowUpload.mediaID).catch(() => null)
check(slowMS !== null && slowType && !slowType.includes("svg"),
	`reloading while an avatar downloads still shows it (${slowMS ?? "-"} ms after reload, ${slowType ?? "not loaded"})`)
if (slowMS === null || !slowType || slowType.includes("svg")) {
	console.log(logs.filter(line => line.includes(slowUpload.mediaID)).join("\n"))
}
slowMedia.clear()

// Restart with a backlog: more messages than the sync timeline limit in Big.
await page.close()
await sleep(2000)
const backlogStart = Date.now()
for (let i = 1; i <= BIG; i++) {
	await send(bob, big, `backlog ${i}`)
}
for (let i = 1; i <= 5; i++) {
	await send(bob, small, `while away ${i}`)
}
console.log(`     sent ${BIG + 5} messages while closed in ${Date.now() - backlogStart} ms`)

const logStart = logs.length
page = await context.newPage()
attach(page)
const openStart = Date.now()
await page.goto(baseURL)
await waitFor(() => roomState(page, big), 60000, "room list after restart")
const listMS = Date.now() - openStart
await waitFor(async () => (await roomState(page, big))?.preview === `backlog ${BIG}`, 60000, "catch-up")
const catchupMS = Date.now() - openStart
check(true, `after restart: room list in ${listMS} ms, caught up in ${catchupMS} ms`)
const avatarMS = await waitFor(() => avatarImage(page), 30000, "room avatar after the restart").catch(() => null)
const avatarType = await avatarImage(page).catch(() => null)
check(avatarMS !== null && avatarType && !avatarType.includes("svg"),
	`uncached room avatar loads after a restart (${avatarMS ?? "-"} ms, ${avatarType ?? "not loaded"})`)
const storedType = await waitFor(() => roomAvatar(page, brokenID), 30000, "undecodable avatar after the restart")
	.then(() => roomAvatar(page, brokenID)).catch(() => null)
check(storedType?.includes("svg"),
	`a stored full-size file for an undecodable avatar is replaced by the fallback (${storedType ?? "broken image"})`)
const bigState = await roomState(page, big)
const smallState = await roomState(page, small)
console.log(`     Big: ${BIG} new, unread shown ${bigState.unread}; Small: 5 new, unread shown ${smallState.unread}`)
check(smallState.unread === 5, `Small unread after restart is 5 (got ${smallState.unread})`)
// With more new messages than the sync timeline limit (100), the server
// sends a limited timeline and hicli only counts what it received; the gap
// isn't counted. This checks it is at least that, not zero.
check(bigState.unread >= Math.min(BIG, 100),
	`Big unread after restart counts at least the received events (${BIG} new, shows ${bigState.unread})`)
for (const line of logs.slice(logStart)) {
	if (/Sync response received|Processed sync response/.test(line)) {
		console.log(`     log: ${line.slice(0, 400)}`)
	}
}

// Logout: page reloads to the login screen, and logging in again works.
await page.evaluate(() => window.client.logout()).catch(() => {})
await page.waitForSelector("#mxlogin-username", { timeout: 60000 })
check(true, "logout returned to the login screen")
await loginAndVerify()
await waitFor(() => roomState(page, big), 60000, "room list after logging in again")
check(true, "logging in again after logout works (needed the recovery key again, so local state was wiped)")

await browser.close()
server.close()
proxy.close()
if (failures.length) {
	console.log("\nBrowser log (last 60 lines):")
	console.log(logs.slice(-60).join("\n"))
	console.log(`\n${failures.length} check(s) failed`)
	process.exit(1)
}
console.log("\nSYNAPSE TEST OK")
// The proxy's keep-alive connections to the homeserver would keep node running.
process.exit(0)
