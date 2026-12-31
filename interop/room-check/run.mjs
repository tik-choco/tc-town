// Two separate Chromium processes use a build of tc-town together: characters
// go through the plaza room, chat replies through an AI Network room. WebRTC is
// real; signaling uses mistseed's in-process relays, so nothing outside this
// machine is contacted. See docs/mistseed-room-check.md.
//
//   node interop/room-check/run.mjs [--dist DIR] [--from DIR] [--peer-dist DIR] [--out FILE]
//
// --from starts both browsers on another build (the previous version) and then
// switches the same address to --dist, as an update of the site would.
// --peer-dist keeps browser B on another build after that.
// CHROMIUM_PATH picks the browser; otherwise Playwright's own is used.
import { createHash, randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { LocalRelays, isolatedArgs } from "@tik-choco/mistseed/testing";
import { chromium } from "playwright-core";

const { values: args } = parseArgs({
  options: {
    dist: { type: "string", default: "dist" },
    from: { type: "string" },
    "peer-dist": { type: "string" },
    out: { type: "string" },
  },
});
const TIMEOUT_MS = Number(process.env.CHECK_TIMEOUT_MS ?? 30_000);
const NODE_KEY = "tc-town-mistai-node-id-v1";
const DID_KEY = "tc-town-did-identity-v1";
const CHARACTERS_KEY = "tc-town:characters";
const SESSIONS_KEY = "tc-town:conversations";
const run = randomUUID().slice(0, 8);
const AI_ROOM = `room-check-${run}`;
const MODEL = "check-model";
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".wasm": "application/wasm", ".svg": "image/svg+xml", ".png": "image/png", ".webmanifest": "application/json" };

/** Serves a build, plus a fake OpenAI-compatible endpoint under /v1. */
async function serve(dir) {
  const site = { root: "", aiRequests: 0, server: null, url: "" };
  site.use = async (next) => {
    await readFile(resolve(next, "index.html")); // fail now if this is not a build
    site.root = resolve(next);
  };
  await site.use(dir);
  site.server = createServer(async (request, response) => {
    const path = decodeURIComponent(new URL(request.url, "http://x").pathname);
    if (path === "/v1/chat/completions") {
      site.aiRequests++;
      let body = "";
      for await (const chunk of request) body += chunk;
      const asked = body.match(/Question \S+/g)?.at(-1) ?? "nothing";
      response.writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ choices: [{ message: { role: "assistant", content: `Answer to ${asked}` } }] }));
      return;
    }
    const file = resolve(site.root, `.${path.endsWith("/") ? `${path}index.html` : path}`);
    try {
      if (!file.startsWith(site.root + sep)) throw new Error("outside the build");
      const body = await readFile(file);
      response.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream", "cache-control": "no-store" }).end(body);
    } catch {
      response.writeHead(404).end();
    }
  });
  await new Promise((done, fail) => site.server.once("error", fail).listen(0, "127.0.0.1", done));
  cleanup.push(() => site.server.close());
  site.url = `http://127.0.0.1:${site.server.address().port}/`;
  return site;
}

async function until(what, test) {
  const deadline = Date.now() + TIMEOUT_MS;
  while (!await test()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting until ${what}`);
    await new Promise((done) => setTimeout(done, 100));
  }
}

const relays = new LocalRelays();
const pageErrors = [];
const cleanup = [];
let characterCount = 0;
let answerCount = 0;

/** Only A has a model; B can reach it through the AI Network room alone. */
function aiSettings(name, url) {
  const room = { id: AI_ROOM, label: "Room", baseUrl: `mist-network://${AI_ROOM}`, apiKey: "" };
  const http = { id: "http", label: "Endpoint", baseUrl: `${url}v1`, apiKey: "", models: [MODEL] };
  const shares = name === "a";
  return {
    config: {
      v: 1, providers: shares ? [http, room] : [room], presets: [], defaultPresetId: "", network: { roomId: "" },
      defaultModel: { providerId: shares ? "http" : AI_ROOM, model: MODEL }, updatedAt: new Date().toISOString(),
    },
    local: {
      schemaVersion: 2, tasks: {}, recentModels: [], expressionMode: "off",
      roomProvide: shares ? { [AI_ROOM]: { enabled: true, shared: [{ providerId: "http", model: MODEL }] } } : {},
    },
  };
}

async function open(name, site) {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined, args: isolatedArgs(site.url) });
  cleanup.push(() => browser.close());
  const context = await browser.newContext({ serviceWorkers: "block", locale: "en-US", viewport: { width: 1280, height: 900 } });
  await relays.isolate(context, site.url);
  const now = new Date().toISOString();
  const sheet = (n) => ({ name: `Nora ${name}${n} ${run}`, summary: `Summary ${name}${n} ${run}`, persona: "", speechStyle: "", likes: "", relationships: "", notes: "" });
  const characters = Array.from({ length: 4 }, (_, i) => ({
    id: `check-${run}-${name}${i + 1}`, createdAt: now, updatedAt: now, avatar: null, sheet: sheet(i + 1), llmProfileId: "", llmMigrationV2: true,
  }));
  const nodeId = `check-node-${name}-${run}`;
  // A browser that used tc-town before: its node id and characters are already saved.
  await context.addInitScript((entries) => {
    if (localStorage.getItem("room-check-seeded")) return;
    localStorage.setItem("room-check-seeded", "1");
    for (const [key, value] of entries) localStorage.setItem(key, value);
  }, Object.entries({
    [NODE_KEY]: nodeId,
    [CHARACTERS_KEY]: JSON.stringify(characters),
    [SESSIONS_KEY]: JSON.stringify([{ id: `check-session-${name}`, title: "Room check", participantIds: [characters[0].id], createdAt: 1, updatedAt: 1 }]),
    "tc-town:onboarding-done": "1",
    "tc-town:app-settings": JSON.stringify({ theme: "light", language: "en" }),
    "tc-shared-llm-config-v1": JSON.stringify(aiSettings(name, site.url).config),
    "tc-town:provider-settings": JSON.stringify(aiSettings(name, site.url).local),
  }));
  const page = await context.newPage();
  page.setDefaultTimeout(TIMEOUT_MS);
  page.on("pageerror", (error) => pageErrors.push(`[${name}] ${error}`));
  if (process.env.CHECK_LOG) page.on("console", (message) => console.error(`[${name}] ${message.text()}`));
  await page.goto(site.url);
  return { name, page, site, nodeId, toShare: characters.slice(1), questions: [], own: characters.map((c) => c.id) };
}

const text = (player) => player.page.locator("main").innerText();
const view = (player, label) => player.page.locator(".tc-town-nav").getByRole("button", { name: label, exact: true }).click();
const links = (player, from = 0) => player.page.evaluate(
  (start) => globalThis.__roomLinks.slice(start).filter((link) => link.connectionState === "connected").length, from);
const linkCount = (player) => player.page.evaluate(() => globalThis.__roomLinks.length);

async function joinPlaza(player) {
  await view(player, "Plaza");
  await player.page.locator(".cat-conn-status-connected").waitFor();
}

/** `from` publishes one new character; `to`, already on the plaza, must see it arrive and import its data. */
async function shareCharacter(from, to) {
  const character = from.toShare.shift();
  await joinPlaza(to);
  if ((await text(to)).includes(character.sheet.name)) throw new Error("the character was there before it was shared");
  await view(from, "Characters");
  await from.page.locator(".cv-list-item", { hasText: character.sheet.name }).click();
  await from.page.locator(".cv-share-actions, .cv-publish-prompt").getByRole("button", { name: "Publish to Plaza" }).first().click();
  await from.page.locator(".cv-share-chip").waitFor();
  // The first announcement can precede the peer link. Like a user, reopen the plaza to ask for the history.
  const card = to.page.locator(".cat-card", { hasText: character.sheet.name });
  let reopened = 0;
  while (!await card.waitFor({ timeout: 2_500 }).then(() => true, () => false)) {
    if (++reopened > 8) throw new Error(`${to.name} never saw the character shared by ${from.name}`);
    await view(to, "Worlds");
    await joinPlaza(to);
  }
  await card.getByRole("button", { name: "Import" }).click();
  await until(`${to.name} has the data of the character shared by ${from.name}`, () => to.page.evaluate(([key, id, summary]) =>
    JSON.parse(localStorage.getItem(key)).some((c) => c.id === id && c.sheet.summary === summary), [CHARACTERS_KEY, character.id, character.sheet.summary]));
  characterCount++;
  result.plazaReopened += reopened;
}

/** The player asks its own character something; B's answers come from A's model over the room. */
async function ask(player) {
  const question = `Question ${run}-${player.name}${player.questions.length + 1}`;
  await openChat(player);
  const box = player.page.locator(".tc-chat-textarea");
  await box.fill(question);
  await box.press("Enter");
  await until(`${player.name} gets an answer`, async () => (await text(player)).includes(`Answer to ${question}`));
  player.questions.push(question);
  answerCount++;
}

async function openChat(player) {
  await view(player, "Conversation");
  await player.page.locator(".tc-chat-session-main", { hasText: "Room check" }).click();
  await player.page.locator(".tc-chat-textarea").waitFor();
}

const saved = (player) => player.page.evaluate(([node, did, characters, own]) => ({
  node: localStorage.getItem(node),
  did: localStorage.getItem(did),
  characters: JSON.stringify(JSON.parse(localStorage.getItem(characters)).filter((c) => own.includes(c.id))),
}), [NODE_KEY, DID_KEY, CHARACTERS_KEY, player.own]);

/** Node id, DID (with its key), own characters and chat history (kept in OPFS) are what they were. */
async function checkSaved(player, before) {
  const after = await saved(player);
  if (after.node !== player.nodeId) throw new Error(`${player.name}: node id changed`);
  if (!before.did) throw new Error(`${player.name}: no DID was saved`);
  for (const key of ["did", "characters"]) if (after[key] !== before[key]) throw new Error(`${player.name}: saved ${key} changed`);
  await openChat(player);
  await until(`${player.name} shows its earlier chat`, async () => {
    const shown = await text(player);
    return player.questions.every((question) => shown.includes(`Answer to ${question}`));
  });
}

async function exchange(a, b) {
  await shareCharacter(a, b);
  await shareCharacter(b, a);
  await ask(b);
}

async function buildHash(dir) {
  const html = await readFile(resolve(dir, "index.html"));
  return createHash("sha256").update(html).digest("hex"); // names every hashed asset
}

const result = {
  date: new Date().toISOString(), node: process.version, browser: null,
  dist: await buildHash(args.dist), from: args.from ? await buildHash(args.from) : null,
  peerDist: args["peer-dist"] ? await buildHash(args["peer-dist"]) : null,
  steps: [], characters: 0, answers: 0, plazaReopened: 0, relayEvents: 0, blocked: [], pageErrors, ok: false, error: null,
};
async function step(name, action) {
  const started = Date.now();
  await action();
  if (pageErrors.length) throw new Error(`${name}: uncaught page errors: ${pageErrors.join("; ")}`);
  result.steps.push({ name, ms: Date.now() - started });
  console.log(`PASS ${name} (${Date.now() - started} ms)`);
}

let players = [];
try {
  const sites = [await serve(args.from ?? args.dist), await serve(args.from ?? args.dist)];
  let a, b, before;
  await step("open two browsers", async () => {
    players = [a, b] = await Promise.all([open("a", sites[0]), open("b", sites[1])]);
    result.browser = a.page.context().browser().version();
  });
  await step("save chat history and DIDs", async () => {
    await ask(a);
    for (const player of players) await joinPlaza(player);
    for (const player of players) await until(`${player.name} has a DID`, async () => Boolean((await saved(player)).did));
    before = await Promise.all(players.map(saved));
  });
  if (args.from) {
    await step("switch to the build under test, saved data unchanged", async () => {
      await sites[0].use(args.dist);
      await sites[1].use(args["peer-dist"] ?? args.dist);
      for (const player of players) await player.page.reload();
      for (const [i, player] of players.entries()) await checkSaved(player, before[i]);
    });
  }
  await step("connect", async () => {
    for (const player of players) await joinPlaza(player);
    for (const player of players) await until(`${player.name} has a WebRTC link`, async () => await links(player) > 0);
  });
  await step("share characters both ways, answer over the AI room", () => exchange(a, b));
  for (const [reloaded, other] of [[b, a], [a, b]]) {
    await step(`reload ${reloaded.name}, reconnect, answer over the AI room`, async () => {
      const old = await linkCount(other);
      await reloaded.page.reload();
      await until(`${other.name} has a new link`, async () => await links(other, old) > 0);
      await ask(b);
    });
  }
  await step("after the reloads, share characters both ways", () => exchange(a, b));
  await step("leave the plaza, keep the AI room", async () => {
    for (const player of players) await view(player, "Worlds");
    await ask(b);
  });
  await step("saved node ids, DIDs, characters and chats are unchanged", async () => {
    for (const player of players) await player.page.reload();
    for (const [i, player] of players.entries()) await checkSaved(player, before[i]);
    if (sites[1].aiRequests) throw new Error("b had its own model");
  });
  result.ok = true;
} catch (error) {
  result.error = String(error?.message ?? error);
  console.error(`FAIL ${result.error}`);
  for (const player of players) {
    console.error(player.name, "links", await player.page.evaluate(() => globalThis.__roomLinks.map((l) => l.connectionState)).catch(() => "?"));
    if (process.env.CHECK_SHOTS) await player.page.screenshot({ path: `${process.env.CHECK_SHOTS}/${player.name}.png` }).catch(() => {});
  }
} finally {
  Object.assign(result, { characters: characterCount, answers: answerCount, relayEvents: relays.events, blocked: [...relays.blocked] });
  for (const close of cleanup.reverse()) await close();
}
if (args.out) await writeFile(args.out, `${JSON.stringify(result, null, 2)}\n`);
console.log(result.ok ? `OK: ${characterCount} characters and ${answerCount} answers delivered` : "NOT OK");
process.exitCode = result.ok ? 0 : 1;
