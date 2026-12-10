import { Controller, Get, Inject, Logger, Param, Query, Res } from "@nestjs/common";
import type { Response } from "express";
import { createHmac, timingSafeEqual } from "node:crypto";
import { Db } from "../db/db.service.js";
import { CONFIG, type Config } from "../config.js";
import { Public } from "../common/auth.js";

/**
 * Open and click tracking for campaigns and automations that have it switched on. Opens come from a 1×1 image (mail apps that load
 * images); clicks go through a signed redirect, so the links can't be used to send people anywhere else.
 * Some mail apps and security scanners load images or follow links on their own, so these are indications, not proof.
 */

const sign = (secret: Buffer, what: string, n = 22) => createHmac("sha256", secret).update(what).digest("base64url").slice(0, n);
const same = (a: string, b: string) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };

export const trackToken = (secret: Buffer, messageId: string) => `${messageId}.${sign(secret, `track:${messageId}`)}`;
function checkTrack(secret: Buffer, token: string): string | null {
  const m = /^([0-9a-f-]{36})\.([A-Za-z0-9_-]{22})$/.exec(token.replace(/\.gif$/, ""));
  return m && same(sign(secret, `track:${m[1]}`), m[2]) ? m[1] : null;
}
const linkSig = (secret: Buffer, messageId: string, url: string) => sign(secret, `click:${messageId}:${url}`, 16);

const unesc = (s: string) => s.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;");

/** Rewrites http(s) links through the click redirect and adds the open pixel. The unsubscribe link is left as it is. */
export function addTracking(html: string, o: { base: string; secret: Buffer; messageId: string; skip: (string | null)[] }) {
  const token = trackToken(o.secret, o.messageId);
  const out = html.replace(/(<a\b[^>]*?\shref\s*=\s*)(["'])(.*?)\2/gi, (all, pre: string, q: string, raw: string) => {
    const url = unesc(raw.trim());
    if (!/^https?:\/\//i.test(url) || o.skip.includes(url) || url.startsWith(`${o.base}/v1/unsubscribe/`)) return all;
    const to = `${o.base}/v1/t/c/${token}?u=${encodeURIComponent(url)}&s=${linkSig(o.secret, o.messageId, url)}`;
    return `${pre}${q}${esc(to)}${q}`;
  });
  const pixel = `<img src="${esc(`${o.base}/v1/t/o/${token}.gif`)}" width="1" height="1" alt="" style="display:block;width:1px;height:1px;border:0">`;
  return /<\/body>/i.test(out) ? out.replace(/<\/body>/i, `${pixel}</body>`) : out + pixel;
}

const GIF = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");
const MAX_CLICK_EVENTS = 50;

@Controller("t")
export class TrackingController {
  private log = new Logger("Tracking");
  constructor(private db: Db, @Inject(CONFIG) private config: Config) {}

  @Public() @Get("o/:token")
  async open(@Param("token") token: string, @Res() res: Response) {
    const id = checkTrack(this.config.secretKey, token);
    if (id) await this.db.query(
      `WITH u AS (UPDATE messages SET opened_at = now() WHERE id = $1 AND opened_at IS NULL AND (campaign_id IS NOT NULL OR automation_id IS NOT NULL) RETURNING id)
       INSERT INTO message_events (message_id, type, detail) SELECT id, 'opened', 'Opened (images loaded).' FROM u`, [id]).catch((e) => this.log.warn(e.message));
    res.status(200).set({ "content-type": "image/gif", "cache-control": "no-store, max-age=0", "referrer-policy": "no-referrer" }).send(GIF);
  }

  @Public() @Get("c/:token")
  async click(@Param("token") token: string, @Query("u") url: string | undefined, @Query("s") s: string | undefined, @Res() res: Response) {
    const id = checkTrack(this.config.secretKey, token);
    if (!id || typeof url !== "string" || typeof s !== "string" || !/^https?:\/\//i.test(url) || !same(linkSig(this.config.secretKey, id, url), s)) {
      res.status(404).set({ "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" }).send("This link isn't valid. If you copied it, check it's complete.");
      return;
    }
    await this.db.query(
      `WITH u AS (UPDATE messages SET clicked_at = coalesce(clicked_at, now()), opened_at = coalesce(opened_at, now()) WHERE id = $1 AND (campaign_id IS NOT NULL OR automation_id IS NOT NULL) RETURNING id)
       INSERT INTO message_events (message_id, type, detail) SELECT id, 'clicked', $2 FROM u
        WHERE (SELECT count(*) FROM message_events e WHERE e.message_id = $1 AND e.type = 'clicked') < ${MAX_CLICK_EVENTS}`, [id, `Clicked ${url.slice(0, 300)}`])
      .catch((e) => this.log.warn(e.message));
    res.status(302).set({ location: url, "cache-control": "no-store", "referrer-policy": "no-referrer" }).send();
  }
}
