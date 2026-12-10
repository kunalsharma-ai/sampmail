import { Body, Controller, Delete, Get, Header, Headers, HttpCode, Param, Post, Put, Query } from "@nestjs/common";
import { z } from "zod";
import { Zod } from "../common/zod.js";
import { Public } from "../common/auth.js";
import { WebmailService } from "./webmail.js";
import { PgpService } from "./pgp.js";

const H = "x-webmail-session";
const Import = z.object({ key: z.string().min(50, "Paste your private key block.").max(200_000, "That's too long for a key."), passphrase: z.string().max(500).default("") });
const People = z.object({ key: z.string().min(50, "Paste their public key block.").max(500_000, "That's too long.") });
const Prefs = z.object({ signByDefault: z.boolean(), encryptByDefault: z.boolean(), autocrypt: z.boolean() });
const Peers = z.object({ addresses: z.string().max(10_000).transform((s) => s.split(",").map((x) => x.trim().toLowerCase()).filter(Boolean).slice(0, 300)) });

/** The person's own PGP key, defaults, other people's public keys, and which recipients mail can be encrypted to. */
@Controller("webmail/pgp")
export class PgpController {
  constructor(private wm: WebmailService, private pgp: PgpService) {}
  @Public() @Get() async status(@Headers(H) h: string | undefined) { return this.pgp.status((await this.wm.session(h)).mailboxId); }
  @Public() @Post("generate") @HttpCode(200) async generate(@Headers(H) h: string | undefined) { return this.pgp.generate(await this.wm.session(h)); }
  @Public() @Post("import") @HttpCode(200) async import(@Headers(H) h: string | undefined, @Body(new Zod(Import)) b: z.infer<typeof Import>) { return this.pgp.import(await this.wm.session(h), b.key, b.passphrase); }
  @Public() @Put("prefs") async prefs(@Headers(H) h: string | undefined, @Body(new Zod(Prefs)) b: z.infer<typeof Prefs>) { return this.pgp.prefs((await this.wm.session(h)).mailboxId, b); }
  @Public() @Delete() async remove(@Headers(H) h: string | undefined) { return this.pgp.remove((await this.wm.session(h)).mailboxId); }
  @Public() @Get("public-key") @Header("content-type", "application/pgp-keys; charset=utf-8") async publicKey(@Headers(H) h: string | undefined) { return this.pgp.publicKey((await this.wm.session(h)).mailboxId); }
  @Public() @Post("people") @HttpCode(200) async addPeople(@Headers(H) h: string | undefined, @Body(new Zod(People)) b: z.infer<typeof People>) { return this.pgp.addPeople((await this.wm.session(h)).mailboxId, b.key); }
  @Public() @Delete("people/:address") async removePerson(@Headers(H) h: string | undefined, @Param("address") a: string) { return this.pgp.removePerson((await this.wm.session(h)).mailboxId, a.toLowerCase().slice(0, 320)); }
  @Public() @Get("peers") async peers(@Headers(H) h: string | undefined, @Query(new Zod(Peers)) q: z.infer<typeof Peers>) {
    const ctx = await this.wm.session(h);
    const known = await this.pgp.peers(ctx.mailboxId, q.addresses);
    return { canEncryptTo: q.addresses.filter((a) => known.has(a) || a === ctx.address.toLowerCase()), missing: q.addresses.filter((a) => !known.has(a) && a !== ctx.address.toLowerCase()) };
  }
}
