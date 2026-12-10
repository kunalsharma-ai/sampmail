import { connect as tcpConnect } from "node:net";
import { connect as tlsConnect } from "node:tls";
import nodemailer from "nodemailer";

/** Network checks the API makes to a mail server from outside, as mail senders and mail apps will. */
export interface Probe { ok: boolean; detail: string }

export function tcpOpen(host: string, port: number, timeoutMs = 6000): Promise<Probe> {
  return new Promise((resolve) => {
    const s = tcpConnect({ host, port });
    const done = (p: Probe) => { s.destroy(); resolve(p); };
    s.setTimeout(timeoutMs, () => done({ ok: false, detail: `no answer on port ${port} within ${timeoutMs / 1000}s` }));
    s.on("connect", () => done({ ok: true, detail: `port ${port} answers` }));
    s.on("error", (e) => done({ ok: false, detail: `port ${port}: ${(e as NodeJS.ErrnoException).code ?? e.message}` }));
  });
}

/** SMTP: greeting, EHLO and TLS (STARTTLS, or TLS from the start on 465), with the certificate checked for the name. */
export async function smtpTls(host: string, port: number, servername: string, implicit: boolean, trustAnyCert: boolean): Promise<Probe> {
  const t = nodemailer.createTransport({ host, port, secure: implicit, requireTLS: !implicit, name: "sampmail-check.invalid",
    tls: { servername, rejectUnauthorized: !trustAnyCert }, connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 15_000 });
  try { await t.verify(); return { ok: true, detail: `SMTP on ${port} answers with ${implicit ? "TLS" : "STARTTLS"}${trustAnyCert ? "" : " and a valid certificate"}` }; }
  catch (e) { return { ok: false, detail: `SMTP on ${port}: ${(e as Error).message}` }; }
  finally { t.close(); }
}

/** IMAPS: TLS handshake with the certificate checked, then the server's "* OK" greeting. */
export function imapsGreeting(host: string, port: number, servername: string, trustAnyCert: boolean): Promise<Probe & { certExpires?: string }> {
  return new Promise((resolve) => {
    const s = tlsConnect({ host, port, servername, rejectUnauthorized: !trustAnyCert });
    let buf = "";
    const done = (p: Probe & { certExpires?: string }) => { s.destroy(); resolve(p); };
    s.setTimeout(10_000, () => done({ ok: false, detail: `IMAPS on ${port}: no greeting` }));
    s.on("data", (d) => {
      buf += d.toString();
      if (buf.includes("\n")) {
        const cert = s.getPeerCertificate();
        done(buf.startsWith("* OK") ? { ok: true, detail: `IMAPS on ${port} answers${trustAnyCert ? "" : " with a valid certificate"}`, certExpires: cert?.valid_to } : { ok: false, detail: `IMAPS on ${port} said: ${buf.trim().slice(0, 120)}` });
      }
    });
    s.on("error", (e) => done({ ok: false, detail: `IMAPS on ${port}: ${e.message}` }));
  });
}
