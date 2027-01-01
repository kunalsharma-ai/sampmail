import { Controller, Get, Header, Inject, Injectable, Query, Res } from "@nestjs/common";
import type { Response } from "express";
import { Public } from "../common/auth.js";
import { CONFIG, type Config } from "../config.js";

const DOMAIN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9-]{2,63}$/;
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/**
 * Automatic setup for Thunderbird and other apps that read Mozilla's "autoconfig" files. An app looks at
 * autoconfig.<the address's domain>, then at autoconfig.<domain of its MX host>, so one DNS name next to the mail
 * server covers every customer domain. The answer is the same for every address: it can't be used to find out who exists.
 */
@Injectable()
export class AutoconfigService {
  constructor(@Inject(CONFIG) private config: Config) {}

  xml(emailaddress: unknown): string | null {
    const m = this.config.mailClient;
    if (!m) return null;
    const asked = typeof emailaddress === "string" ? emailaddress.slice(emailaddress.lastIndexOf("@") + 1).toLowerCase() : "";
    const domain = DOMAIN.test(asked) ? asked : m.imapHost.toLowerCase();
    return `<?xml version="1.0" encoding="UTF-8"?>
<clientConfig version="1.1">
  <emailProvider id="${esc(domain)}">
    <domain>${esc(domain)}</domain>
    <displayName>SampMail</displayName>
    <displayShortName>SampMail</displayShortName>
    <incomingServer type="imap">
      <hostname>${esc(m.imapHost)}</hostname>
      <port>993</port>
      <socketType>SSL</socketType>
      <authentication>password-cleartext</authentication>
      <username>%EMAILADDRESS%</username>
    </incomingServer>
    <outgoingServer type="smtp">
      <hostname>${esc(m.smtpHost)}</hostname>
      <port>587</port>
      <socketType>STARTTLS</socketType>
      <authentication>password-cleartext</authentication>
      <username>%EMAILADDRESS%</username>
    </outgoingServer>
  </emailProvider>
</clientConfig>
`;
  }
}

/** The paths apps ask for, outside /v1. */
export const AUTOCONFIG_PATHS = ["mail/config-v1.1.xml", ".well-known/autoconfig/mail/config-v1.1.xml", ".well-known/client-autoconfig.xml"];

@Controller()
export class AutoconfigController {
  constructor(private s: AutoconfigService) {}
  @Public() @Get(AUTOCONFIG_PATHS) @Header("cache-control", "max-age=300")
  mailAppSetup(@Query("emailaddress") address: unknown, @Res() res: Response) {
    const xml = this.s.xml(address);
    if (xml === null) { res.status(404).type("text/plain").send("The mail server's address for mail apps isn't set.\n"); return; }
    res.status(200).type("text/xml; charset=utf-8").send(xml);
  }
}
