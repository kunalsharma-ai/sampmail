"use client";

import { useEffect, useState } from "react";
import { Copy, Download, X } from "lucide-react";
import QRCode from "qrcode";
import type { MailHosts } from "@/lib/api";
import { useStore } from "@/lib/store";
import { saveFile } from "@/lib/native";
import { outlookFileName, outlookProfile, type MailAccount } from "@/lib/outlook";
import { appleFileName, appleProfile, thunderbirdQr } from "@/lib/mail-apps";

export const NO_MAIL_HOSTS = "The mail server's address for mail apps isn't set yet. A platform admin can set it in Super Admin → Services, under Webmail (\"Shown for mail apps\").";

export const incoming = (h: MailHosts) => `${h.imapHost}, port ${h.imapPort}, SSL/TLS`;
export const outgoing = (h: MailHosts) => `${h.smtpHost}, port ${h.smtpPort}, ${h.smtpTls === "tls" ? "SSL/TLS" : "STARTTLS"}`;

const APPS = [["outlook", "Outlook"], ["apple", "iPhone, iPad, Mac"], ["android", "Android"], ["thunderbird", "Thunderbird, Evolution"], ["other", "Other apps"]] as const;
type App = (typeof APPS)[number][0];

const Steps = ({ title, items }: { title: string; items: string[] }) => (
  <div><b>{title}</b><ol className="m-0 mt-1 pl-5 grid gap-1 list-decimal">{items.map((x) => <li key={x}>{x}</li>)}</ol></div>
);

function Manual({ a }: { a: MailAccount }) {
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-1 m-0">
      <dt className="muted">Incoming (IMAP)</dt><dd className="m-0 mono break-all">{incoming(a)}</dd>
      <dt className="muted">Outgoing (SMTP)</dt><dd className="m-0 mono break-all">{outgoing(a)}</dd>
      <dt className="muted">Username</dt><dd className="m-0 mono break-all">{a.address}</dd>
    </dl>
  );
}

function Qr({ text, label }: { text: string; label: string }) {
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => { let on = true; QRCode.toDataURL(text, { margin: 2, width: 240 }).then((u) => { if (on) setSrc(u); }, () => undefined); return () => { on = false; }; }, [text]);
  // eslint-disable-next-line @next/next/no-img-element
  return src ? <img src={src} alt={label} width={240} height={240} className="rounded-[12px]" /> : <span className="muted" role="status">Making the QR code…</span>;
}

/** One mailbox's setup for each kind of mail app: a file where the app opens one, otherwise the quickest way it has. */
export function MailAppSetup({ box, hosts, onClose }: { box: { address: string; name: string }; hosts: MailHosts | null; onClose: () => void }) {
  const { notify } = useStore();
  const [app, setApp] = useState<App>("outlook");
  const copy = async (t: string) => { try { await navigator.clipboard.writeText(t); notify("Copied"); } catch { notify("Copy isn't available here. Select the text instead."); } };
  const a = hosts && { address: box.address, name: box.name, ...hosts };
  const command = `outlook.exe /importprf "%USERPROFILE%\\Downloads\\${outlookFileName(box.address)}"`;
  return (
    <section className="glass p-4 mt-3 grid gap-3 text-[14px]" aria-label={`Mail app setup for ${box.address}`} tabIndex={-1} ref={(el) => { if (el && !el.dataset.shown) { el.dataset.shown = "1"; el.focus({ preventScroll: true }); el.scrollIntoView({ block: "nearest" }); } }}>
      <div className="flex items-center gap-2"><b className="flex-1 break-all">Mail app setup for {box.address}</b><button className="icon-btn" aria-label="Close mail app setup" onClick={onClose}><X size={16} /></button></div>
      {!a ? <p className="m-0">{NO_MAIL_HOSTS}</p> : (
        <>
          <div className="tabs flex-wrap" role="tablist" aria-label="Mail app">
            {APPS.map(([k, l]) => <button key={k} role="tab" aria-selected={app === k} className="tab" onClick={() => setApp(k)}>{l}</button>)}
          </div>
          {app === "outlook" && <>
            <button className="btn btn-primary justify-self-start" onClick={() => void saveFile(new Blob([outlookProfile(a)], { type: "application/octet-stream" }), outlookFileName(a.address))}><Download size={16} /> Download Outlook setup file</button>
            <Steps title="Classic Outlook on Windows" items={["Close Outlook on that person's computer.", "Open the downloaded file once. Outlook starts and adds the account next to any others.", "Type the mailbox password when Outlook asks, and tick the box to remember it."]} />
            <div className="grid gap-1"><span className="muted text-[13px]">If Windows doesn't know how to open the file, press Windows + R and paste this:</span>
              <div className="flex gap-2 items-center"><code className="mono text-[13px] break-all flex-1">{command}</code><button className="icon-btn" aria-label="Copy the command" onClick={() => copy(command)}><Copy size={14} /></button></div></div>
            <div className="grid gap-1"><b>New Outlook, and Outlook on Mac and phones</b><span>These can't open setup files. Choose Add account, then IMAP, and type:</span><Manual a={a} /></div>
          </>}
          {app === "apple" && <>
            <button className="btn btn-primary justify-self-start" onClick={() => void saveFile(new Blob([appleProfile(a)], { type: "application/x-apple-aspen-config" }), appleFileName(a.address))}><Download size={16} /> Download Apple setup file</button>
            <Steps title="iPhone and iPad" items={["Send the file to the person, for example by email or AirDrop, and open it on the phone.", "Within 8 minutes, open Settings and tap Profile Downloaded, then Install.", "Type the mailbox password when asked. The account appears in the Mail app."]} />
            <Steps title="Mac" items={["Open the file.", "Go to System Settings → General → Device Management and double-click the profile.", "Choose Install and type the mailbox password."]} />
            <span className="muted text-[13px]">Apple marks the profile as not signed or not verified. That is expected for this file.</span>
          </>}
          {app === "android" && <>
            <div className="flex gap-4 flex-wrap items-start"><Qr text={thunderbirdQr(a)} label={`QR code that sets up ${a.address} in Thunderbird for Android`} />
              <div className="grid gap-3 flex-1 min-w-[240px]"><Steps title="Thunderbird for Android" items={["Install Thunderbird from the Play Store and open it.", "Tap Start, then Import settings. If Thunderbird is already in use: menu → settings → Import settings → Read QR code.", "Scan this code, tap Import and type the mailbox password."]} /></div></div>
            <div className="grid gap-1"><b>Gmail, Samsung Email and other Android apps</b><span>These have no setup file. Add an account of the type Other or IMAP and type:</span><Manual a={a} /></div>
          </>}
          {app === "thunderbird" && <>
            <Steps title="Thunderbird on a computer" items={["Choose Add account, then Email, and type the name, the address and the mailbox password.", "Choose to set it up by hand and type the servers below. For both, the username is the full address.", "Finish. Thunderbird checks the password and opens the inbox."]} />
            <Steps title="Evolution (Linux)" items={["Choose New → Mail Account, type the name and address, and untick the option to look up the server details.", "Type the servers below for receiving and sending. For both, the username is the full address and the authentication is Password.", "Type the mailbox password as soon as Evolution asks. If that window stays open too long, the server hangs up and Evolution says \"Connection timed out\"."]} />
            <Manual a={a} />
            <span className="muted text-[13px]">Neither app has a setup file to open.</span>
          </>}
          {app === "other" && <><span>Any app that supports IMAP works. Add an IMAP account and type:</span><Manual a={a} /></>}
          <span className="muted text-[13px]">Nothing here contains the password. If it's lost, use New password.</span>
        </>
      )}
    </section>
  );
}
