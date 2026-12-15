import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";

// Push notifications for the Mist iOS app through Bark (https://bark.day.app).
//
// Sideloaded builds can't use Apple push themselves, so when an agent finishes a reply the
// gateway sends it to Bark, which delivers it as a message-style notification with the
// character's photo. Mist registers each phone here (Bark key, encryption key, characters and
// their photos) and reports whether it's open, so replies only go to Bark while Mist is closed.
//
//   POST /mist/push/register   (gateway token)  register or remove a phone
//   POST /mist/push/presence   (gateway token)  { deviceId, foreground }
//   POST /mist/push/test       (gateway token)  send a test push to a phone
//   GET  /mist/push/avatar/<hash>.png           character photos for Bark's icon (unguessable)
//
// Mist installs this with `plugins.install` (git source) and enables it with
// hooks.allowConversationAccess. Set `skipChannels` to leave out channels that already notify.

const DIR = join(homedir(), ".openclaw", "mist-push");
const DEVICES = join(DIR, "devices.json");
const AVATARS = join(DIR, "avatars");
/** How long a "Mist is open" report lasts; the app refreshes it every minute while open. */
const FOREGROUND_TTL_MS = 150_000;

interface CharacterEntry {
  characterId: string;
  agentId: string;
  name: string;
  avatar?: string; // file name in AVATARS
  muted?: boolean;
}

interface Device {
  server: string;
  key: string;
  /** AES-256-CBC key (32 ASCII characters) set in Bark's encryption settings. */
  encryptionKey?: string;
  /** Base URL the phone uses to reach this gateway (for avatar links). */
  baseURL: string;
  characters: CharacterEntry[];
  foregroundUntil: number;
  updatedAt: string;
}

type Devices = Record<string, Device>;

function readDevices(): Devices {
  try {
    return JSON.parse(readFileSync(DEVICES, "utf8"));
  } catch {
    return {};
  }
}

function writeDevices(d: Devices) {
  mkdirSync(DIR, { recursive: true, mode: 0o700 });
  const tmp = `${DEVICES}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(d, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, DEVICES);
}

function resolveAgentId(ctx: any): string {
  if (typeof ctx?.agentId === "string" && ctx.agentId.trim()) return ctx.agentId.trim();
  const sk = typeof ctx?.sessionKey === "string" ? ctx.sessionKey : "";
  const m = /^agent:([^:]+):/.exec(sk);
  return m ? m[1] : "main";
}

function textOf(message: any): string {
  const c = message?.content;
  if (typeof c === "string") return c;
  if (Array.isArray(c)) {
    return c
      .filter((p: any) => p?.type === "text" && typeof p.text === "string")
      .map((p: any) => p.text)
      .join("\n");
  }
  return "";
}

const COMPONENT_SUMMARY: Record<string, string> = {
  poll: "Sent a poll",
  chart: "Sent a chart",
  sparkline: "Sent a chart",
  song: "Shared music",
  track: "Shared music",
  album: "Shared music",
  voice: "Sent a voice message",
  audio: "Sent a voice message",
  video: "Shared a video",
  map: "Shared a location",
  checklist: "Sent a checklist",
  image: "Sent an image",
  ticker: "Sent a price update",
};

/** Plain notification text from a raw reply, like Mist's own notifications. */
function notificationBody(raw: string): string | null {
  let text = raw;
  let summary: string | null = null;
  if (/\[\[\s*tts(:text)?\s*\]\]/i.test(text)) summary = "Sent a voice message";
  text = text.replace(/\[\[\s*tts:text\s*\]\][\s\S]*?\[\[\s*\/tts:text\s*\]\]/gi, "");
  text = text.replace(/```mist-ui\s*([\s\S]*?)```/gi, (_m, json) => {
    if (!summary) {
      try {
        const node = JSON.parse(json);
        summary = (typeof node?.title === "string" && node.title) || COMPONENT_SUMMARY[node?.type] || "Sent a card";
      } catch {
        summary = "Sent a card";
      }
    }
    return "";
  });
  const react = /\[\[\s*react\s*:\s*([^\]\s]+)\s*\]\]/i.exec(text)?.[1];
  text = text
    .replace(/\[\[[^\]]*\]\]/g, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\*\*|__|`/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (/^(HEARTBEAT_OK|NO_REPLY)$/i.test(text)) return null;
  if (text) return text.length > 240 ? text.slice(0, 239) + "…" : text;
  if (summary) return summary;
  if (react) return `Reacted ${react}`;
  return null;
}

function encrypt(payload: object, key: string): { ciphertext: string; iv: string } {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  const iv = Array.from(randomBytes(16), (b) => alphabet[b % alphabet.length]).join("");
  const cipher = createCipheriv("aes-256-cbc", Buffer.from(key, "utf8"), Buffer.from(iv, "utf8"));
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(payload), "utf8"), cipher.final()]).toString("base64");
  return { ciphertext, iv };
}

async function sendBark(device: Device, payload: Record<string, unknown>) {
  const server = (device.server || "https://api.day.app").replace(/\/+$/, "");
  const body: Record<string, unknown> =
    device.encryptionKey && device.encryptionKey.length === 32
      ? { device_key: device.key, ...encrypt(payload, device.encryptionKey) }
      : { device_key: device.key, ...payload };
  const res = await fetch(`${server}/push`, {
    method: "POST",
    headers: { "content-type": "application/json; charset=utf-8" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`bark ${res.status}: ${text.slice(0, 200)}`);
  try {
    const j = JSON.parse(text);
    if (j?.code && j.code !== 200) throw new Error(`bark ${j.code}: ${j.message ?? ""}`);
  } catch (e) {
    if (e instanceof SyntaxError) return;
    throw e;
  }
}

function pushPayload(device: Device, c: CharacterEntry, body: string, sessionKey?: string): Record<string, unknown> {
  const params = new URLSearchParams({ character: c.characterId });
  if (sessionKey) params.set("session", sessionKey);
  const p: Record<string, unknown> = {
    title: c.name,
    body,
    group: `mist-${c.characterId}`,
    url: `mist://open?${params}`,
  };
  if (c.avatar) p.icon = `${device.baseURL.replace(/\/+$/, "")}/mist/push/avatar/${c.avatar}`;
  return p;
}

export default definePluginEntry({
  id: "mist-push",
  name: "Mist push",
  description: "Sends replies to the Mist iOS app as Bark notifications while the app is closed.",
  register(api) {
    const log = (m: string) => (api as any).logger?.warn?.(m) ?? console.warn(m);
    const info = (m: string) => (api as any).logger?.info?.(m) ?? console.log(m);
    mkdirSync(AVATARS, { recursive: true, mode: 0o700 });

    api.on("agent_end", async (event: any, ctx: any) => {
      if (!event?.success) return;
      const channel = String(ctx?.channel ?? ctx?.messageProvider ?? "");
      // Channels with their own notifications (set in the plugin config).
      const skip = (api as any).pluginConfig?.skipChannels;
      if (channel && Array.isArray(skip) && skip.includes(channel)) return;
      const messages: any[] = Array.isArray(event?.messages) ? event.messages : [];
      const last = [...messages].reverse().find((m) => m?.role === "assistant" && textOf(m).trim());
      if (!last) return;
      const body = notificationBody(textOf(last));
      if (!body) return;

      const agentId = resolveAgentId(ctx);
      const sessionKey = typeof ctx?.sessionKey === "string" ? ctx.sessionKey : undefined;
      const now = Date.now();
      for (const [id, device] of Object.entries(readDevices())) {
        const c = device.characters.find((x) => x.agentId === agentId && !x.muted);
        const open = device.foregroundUntil > now;
        info(`mist-push: ${agentId} ${sessionKey ?? "?"} via ${channel || "?"} -> ${id.slice(0, 8)} ${!c ? "no character" : open ? "skipped, Mist open" : "sending"}`);
        if (!c || open) continue;
        try {
          await sendBark(device, pushPayload(device, c, body, sessionKey));
        } catch (e) {
          log(`mist-push: push to ${id.slice(0, 8)} failed: ${String(e)}`);
        }
      }
    });

    const send = (res: any, code: number, body: unknown) => {
      res.statusCode = code;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(body));
      return true;
    };

    async function readJSON(req: any, limit: number): Promise<any> {
      let raw = "";
      for await (const chunk of req) {
        raw += chunk;
        if (raw.length > limit) throw new Error("too large");
      }
      return JSON.parse(raw || "{}");
    }

    const validId = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9-]{8,64}$/.test(v);

    api.registerHttpRoute({
      path: "/mist/push/register",
      auth: "gateway",
      match: "exact",
      handler: async (req: any, res: any) => {
        if (req.method !== "POST") return send(res, 405, { error: "POST" });
        let b: any;
        try {
          b = await readJSON(req, 4_000_000);
        } catch (e) {
          return send(res, 400, { error: String(e) });
        }
        if (!validId(b?.deviceId)) return send(res, 400, { error: "deviceId required" });
        const devices = readDevices();
        if (b.enabled === false) {
          delete devices[b.deviceId];
          writeDevices(devices);
          return send(res, 200, { ok: true, removed: true });
        }
        if (typeof b.key !== "string" || !/^[A-Za-z0-9_-]{6,128}$/.test(b.key)) return send(res, 400, { error: "Bark key required" });
        if (typeof b.baseURL !== "string" || !/^https?:\/\//.test(b.baseURL)) return send(res, 400, { error: "baseURL required" });
        const encryptionKey = typeof b.encryptionKey === "string" && b.encryptionKey.length === 32 ? b.encryptionKey : undefined;
        const characters: CharacterEntry[] = [];
        for (const c of Array.isArray(b.characters) ? b.characters : []) {
          if (!validId(c?.characterId) || typeof c?.agentId !== "string" || typeof c?.name !== "string") continue;
          let avatar: string | undefined;
          if (typeof c.avatarPNG === "string" && c.avatarPNG) {
            const png = Buffer.from(c.avatarPNG, "base64");
            // The phone caches Bark icons by URL, so the name changes whenever the photo does.
            avatar = createHash("sha256").update(b.deviceId).update(png).digest("hex").slice(0, 40) + ".png";
            const path = join(AVATARS, avatar);
            if (!existsSync(path)) writeFileSync(path, png, { mode: 0o600 });
          }
          characters.push({ characterId: c.characterId, agentId: c.agentId, name: c.name.slice(0, 80), avatar, muted: !!c.muted });
        }
        devices[b.deviceId] = {
          server: typeof b.server === "string" && /^https?:\/\//.test(b.server) ? b.server : "https://api.day.app",
          key: b.key,
          encryptionKey,
          baseURL: b.baseURL,
          characters,
          foregroundUntil: devices[b.deviceId]?.foregroundUntil ?? 0,
          updatedAt: new Date().toISOString(),
        };
        writeDevices(devices);
        return send(res, 200, { ok: true, characters: characters.length, encrypted: !!encryptionKey });
      },
    });

    api.registerHttpRoute({
      path: "/mist/push/presence",
      auth: "gateway",
      match: "exact",
      handler: async (req: any, res: any) => {
        if (req.method !== "POST") return send(res, 405, { error: "POST" });
        let b: any;
        try {
          b = await readJSON(req, 4096);
        } catch (e) {
          return send(res, 400, { error: String(e) });
        }
        const devices = readDevices();
        const d = validId(b?.deviceId) ? devices[b.deviceId] : undefined;
        if (!d) return send(res, 404, { error: "not registered" });
        d.foregroundUntil = b.foreground ? Date.now() + FOREGROUND_TTL_MS : 0;
        writeDevices(devices);
        return send(res, 200, { ok: true });
      },
    });

    api.registerHttpRoute({
      path: "/mist/push/test",
      auth: "gateway",
      match: "exact",
      handler: async (req: any, res: any) => {
        if (req.method !== "POST") return send(res, 405, { error: "POST" });
        let b: any;
        try {
          b = await readJSON(req, 4096);
        } catch (e) {
          return send(res, 400, { error: String(e) });
        }
        const d = validId(b?.deviceId) ? readDevices()[b.deviceId] : undefined;
        if (!d) return send(res, 404, { error: "not registered" });
        const c = d.characters.find((x) => x.characterId === b.characterId) ?? d.characters[0];
        if (!c) return send(res, 400, { error: "no characters registered" });
        try {
          await sendBark(d, pushPayload(d, c, `Bark is set up. Replies from ${c.name} will arrive like this while Mist is closed.`));
          return send(res, 200, { ok: true });
        } catch (e) {
          return send(res, 502, { error: String(e) });
        }
      },
    });

    api.registerHttpRoute({
      path: "/mist/push/avatar/",
      auth: "plugin",
      match: "prefix",
      handler: async (req: any, res: any) => {
        const name = String(req.url ?? "").split("?")[0].split("/").pop() ?? "";
        if (req.method !== "GET" || !/^[a-f0-9]{40}\.png$/.test(name)) {
          res.statusCode = 404;
          res.end();
          return true;
        }
        try {
          const png = readFileSync(join(AVATARS, name));
          res.statusCode = 200;
          res.setHeader("content-type", "image/png");
          res.setHeader("cache-control", "public, max-age=31536000, immutable");
          res.end(png);
        } catch {
          res.statusCode = 404;
          res.end();
        }
        return true;
      },
    });
  },
});
