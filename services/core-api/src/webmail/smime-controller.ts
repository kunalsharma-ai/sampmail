import { Body, Controller, Delete, Get, Headers, HttpCode, Post, Put, Query } from "@nestjs/common";
import { z } from "zod";
import { Zod } from "../common/zod.js";
import { Public } from "../common/auth.js";
import { WebmailService } from "./webmail.js";
import { SmimeService } from "./smime.js";

const H = "x-webmail-session";
const Install = z.object({
  file: z.string().min(10, "Choose your certificate file (.p12 or .pfx).").max(200_000, "That file is too big for a certificate.").regex(/^[A-Za-z0-9+/]*={0,2}$/, "Not valid base64."),
  passphrase: z.string().max(500).default(""),
});
const Prefs = z.object({ signByDefault: z.boolean(), encryptByDefault: z.boolean() });
const Peers = z.object({ addresses: z.string().max(10_000).transform((s) => s.split(",").map((x) => x.trim().toLowerCase()).filter(Boolean).slice(0, 300)) });

/** The person's own S/MIME certificate, defaults, and which recipients mail can be encrypted to. */
@Controller("webmail/smime")
export class SmimeController {
  constructor(private wm: WebmailService, private smime: SmimeService) {}
  @Public() @Get() async status(@Headers(H) h: string | undefined) { return this.smime.status((await this.wm.session(h)).mailboxId); }
  @Public() @Post() @HttpCode(200) async install(@Headers(H) h: string | undefined, @Body(new Zod(Install)) b: z.infer<typeof Install>) { return this.smime.install(await this.wm.session(h), b.file, b.passphrase); }
  @Public() @Put("prefs") async prefs(@Headers(H) h: string | undefined, @Body(new Zod(Prefs)) b: z.infer<typeof Prefs>) { return this.smime.prefs((await this.wm.session(h)).mailboxId, b); }
  @Public() @Delete() async remove(@Headers(H) h: string | undefined) { return this.smime.remove((await this.wm.session(h)).mailboxId); }
  @Public() @Get("peers") async peers(@Headers(H) h: string | undefined, @Query(new Zod(Peers)) q: z.infer<typeof Peers>) {
    const ctx = await this.wm.session(h);
    const known = await this.smime.peers(ctx.mailboxId, q.addresses);
    return { canEncryptTo: q.addresses.filter((a) => known.has(a) || a === ctx.address.toLowerCase()), missing: q.addresses.filter((a) => !known.has(a) && a !== ctx.address.toLowerCase()) };
  }
}
