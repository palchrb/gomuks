// Upgrade test: log in with an old build, then serve a new build from the same
// origin and open the app again, like a deployment that pulls a new image.
//   REG_SECRET=... node upgrade.mjs path/to/old/dist path/to/new/dist
import crypto from "node:crypto"
import http from "node:http"
import fs from "node:fs"
import path from "node:path"
import { launchChromium } from "./browser.js"

const HS = process.env.HS_URL ?? "http://127.0.0.1:8008"
const REG_SECRET = process.env.REG_SECRET
const [oldDist, newDist] = process.argv.slice(2).map(p => path.resolve(p))
if (!REG_SECRET || !oldDist || !newDist) {
	console.error("usage: REG_SECRET=... node upgrade.mjs old/dist new/dist")
	process.exit(2)
}
const types = {
	".html": "text/html", ".js": "text/javascript", ".wasm": "application/wasm", ".json": "application/json",
	".css": "text/css", ".png": "image/png", ".svg": "image/svg+xml",
}
let root = oldDist
const server = http.createServer((req, res) => {
	const url = new URL(req.url, "http://x")
	const file = path.join(root, url.pathname === "/" ? "index.html" : url.pathname)
	if (!file.startsWith(root) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
		res.writeHead(404)
		res.end("not found")
		return
	}
	res.writeHead(200, { "Content-Type": types[path.extname(file)] ?? "application/octet-stream", "Cache-Control": "no-cache" })
	fs.createReadStream(file).pipe(res)
})
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))
const baseURL = `http://127.0.0.1:${server.address().port}`
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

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
const runID = Date.now().toString(36)
const USER1 = await register(`alice-${runID}`, "pw-1")
const USER2 = await register(`bob-${runID}`, "pw-2")
const bob = await api(null, "POST", "/login", {
	type: "m.login.password", identifier: { type: "m.id.user", user: USER2 }, password: "pw-2",
}).then(r => r.access_token)
const rooms = []
for (let i = 0; i < 3; i++) {
	const { room_id } = await api(bob, "POST", "/createRoom", { name: `Room ${i}`, invite: [USER1], preset: "private_chat" })
	rooms.push(room_id)
	for (let j = 0; j < 5; j++) {
		await api(bob, "PUT", `/rooms/${encodeURIComponent(room_id)}/send/m.room.message/t${i}-${j}`, { msgtype: "m.text", body: `msg ${j}` })
	}
}

const browser = await launchChromium()
const context = await browser.newContext()
const logs = []
const attach = (page, tag) => {
	page.on("console", msg => logs.push(`${tag} [${msg.type()}] ${msg.text()}`))
	page.on("pageerror", err => logs.push(`${tag} [pageerror] ${err.stack ?? err}`))
}

// --- Old build ---
let page = await context.newPage()
attach(page, "old")
await page.goto(baseURL)
await page.waitForSelector("#mxlogin-username", { timeout: 60000 })
await page.fill("#mxlogin-username", USER1)
await page.fill("#mxlogin-homeserver-url", HS)
await page.fill("#mxlogin-password", "pw-1")
await page.click("button[type=submit]")
await page.getByRole("button", { name: "Set up encryption" }).click({ timeout: 60000 })
await page.waitForSelector("#mxlogin-recoverykey")
await page.getByRole("button", { name: "Confirm setup" }).click({ timeout: 15000 })
const start = Date.now()
while (Date.now() - start < 60000) {
	const ok = await page.evaluate(ids => ids.every(id => window.client?.store.inviteRooms.has(id) || window.client?.store.rooms.has(id)), rooms).catch(() => false)
	if (ok) {
		break
	}
	await sleep(200)
}
await page.evaluate(ids => Promise.all(ids.map(id => window.client.rpc.joinRoom(id))), rooms)
await sleep(3000)
// Open a room so the old build stores its per-room state too.
await page.evaluate(id => { location.hash = `#/room/${encodeURIComponent(id)}` }, rooms[0])
await sleep(3000)
console.log("old build: logged in, joined", await page.evaluate(() => window.client.store.rooms.size), "rooms")
await page.screenshot({ path: process.env.SHOT_OLD ?? "/tmp/upgrade-old.png" })

// --- Switch to the new build, as if the image was updated ---
root = newDist
for (let attempt = 1; attempt <= 3; attempt++) {
	await page.reload()
	await sleep(8000)
	const state = await page.evaluate(() => ({
		body: document.body.innerText.slice(0, 300),
		rooms: window.client?.store.rooms.size ?? null,
		sw: navigator.serviceWorker.controller?.scriptURL ?? null,
	})).catch(err => ({ error: String(err) }))
	console.log(`new build, load ${attempt}:`, JSON.stringify(state))
	await page.screenshot({ path: `${process.env.SHOT_PREFIX ?? "/tmp/upgrade-new"}-${attempt}.png` })
}
await browser.close()
server.close()
for (const l of logs.filter(l => /Initializing gomuks in wasm|Upgrading database/.test(l))) {
	console.log(l.slice(0, 200))
}
const interesting = logs.filter(l => /error|Error|exceeded|warn/.test(l))
console.log(`\n${interesting.length} error/warn lines:`)
console.log(interesting.slice(-40).join("\n"))
