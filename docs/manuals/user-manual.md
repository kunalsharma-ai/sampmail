# SampMail user manual

For people who use SampMail every day: reading and sending mail, contacts and calendars, shared inboxes, campaigns and the AI tools. Setting up an organisation, domains, servers and security is in the [admin manual](admin-manual.md).

Every screen also has an **i** button that opens a short guide (what it is, why, how, an example and safety notes), and **Ctrl+K** (or **⌘K**) opens the command palette, where you can type what you want to do ("create an email address", "check if my email arrived").

## Contents

1. [Signing in](#1-signing-in)
2. [Finding your way around](#2-finding-your-way-around)
3. [My Email](#3-my-email)
4. [Contacts, calendar, tasks and notes](#4-contacts-calendar-tasks-and-notes)
5. [Mail settings](#5-mail-settings)
6. [Using SampMail on your phone and computer](#6-using-sampmail-on-your-phone-and-computer)
7. [Shared inboxes](#7-shared-inboxes)
8. [Campaigns](#8-campaigns)
9. [Automation](#9-automation)
10. [Templates](#10-templates)
11. [AI Centre](#11-ai-centre)
12. [Checking whether an email arrived](#12-checking-whether-an-email-arrived)
13. [Your account settings and your data](#13-your-account-settings-and-your-data)
14. [Getting help](#14-getting-help)

## 1. Signing in

- **Email and password.** Your admin sends an invitation. Open the link, choose a password (at least 10 characters, not only numbers) and sign in.
- **Two-step sign-in.** If your organisation asks for it, or you turn it on in Settings, you add an authenticator app (Google Authenticator, Microsoft Authenticator, 1Password and similar) by scanning a QR code. SampMail then shows ten **recovery codes**: copy or download them and keep them somewhere safe, away from your phone. If you lose your phone, type a recovery code instead of the 6-digit code; each one works once. Settings → Security shows how many are left and makes a new set (the old set stops working). If you have lost both, ask your organisation's admin (or SampMail support) to reset your two-step sign-in.
- **Passkeys.** In Settings → Security you can add a passkey (Face ID, Windows Hello, a fingerprint or a security key) and then sign in without typing a password.
- **Single sign-on.** If your company uses Microsoft Entra ID, Google Workspace, Okta or another identity provider, choose **Sign in with SSO** and type your work email.
- **Forgot your password?** Use **Forgot your password?** on the sign-in page. The reset link works once and for 30 minutes.

## 2. Finding your way around

The sidebar lists everything you can use. What you see depends on two things:

- **Interface mode** (Settings → Interface mode): **Simple** shows everyday tasks only, **Professional** adds teams, campaigns, templates, automation and analytics, **Expert** adds technical tools (SMTP, DNS, servers, logs).
- **Your role.** You only see screens your role allows. If something you need is missing, ask your admin.

**Home** shows the most common tasks as cards. **Create New** lists everything you can create in one place.

You can change the theme (10 colour themes, light and dark), the text size and motion in Settings, and the language in Settings → Language.

## 3. My Email

Open **My Email** in the sidebar and sign in to your mailbox with its address and mailbox password. (Your mailbox password can differ from your SampMail account password; your admin gives it to you or you set it when the mailbox is created.)

**Recovery email.** In Mail settings → **Recovery email**, add an address you can open without this mailbox, such as a personal one, and type your mailbox password. SampMail sends a link there; it starts working once you open the link and press **Confirm this address** (within 48 hours). Your administrator can also add one for you, and sees only a masked version of it (r•••@gmail.com).

**Forgot your mailbox password?** Choose **Forgot your password?** where you open your mailbox, or **Forgot your password? → I forgot my mailbox password** on the SampMail sign-in page. The link goes to your recovery email and works once, for 30 minutes. The new password replaces the old one in Outlook and every other mail app too, and an S/MIME certificate or PGP key has to be added again. Without a recovery email, ask your administrator for a new password.

### Reading

- Folders are on the left: Inbox, Drafts, Sent, Junk, Trash and any you create.
- Choose a message to read it. Pictures from outside senders are blocked until you choose **Show pictures**, which stops senders tracking when you open mail.
- **Search** looks through sender, subject and text. Filters narrow to unread, flagged or with attachments.
- Mark messages read or unread, flag them, move them to a folder or delete them. Deleting moves a message to Trash; deleting from Trash removes it for good.

### Writing

- **New message**, then type addresses (suggestions come from your contacts), a subject and your message. Use **Add Cc or Bcc** to copy others.
- **Attach files** (up to 20 files per message).
- **Reply**, **Reply all** and **Forward** keep the earlier conversation below your text.
- Drafts save as you type. **Save draft** saves straight away.
- **Send later**: pick a date and time. Scheduled mail is listed under **Scheduled**, where you can cancel it (it goes back to Drafts) or edit it.
- **Snooze**: hide a message until a time you choose. It comes back to the Inbox as unread. **Return now** brings it back early.

### Signed and encrypted mail (S/MIME)

If your organisation uses S/MIME certificates:

1. Mail settings → S/MIME → **Add a certificate**, and choose your `.p12` or `.pfx` file with its password.
2. When writing, choose **Sign** to prove the mail came from you, or **Encrypt** so only the recipient can read it. You can make encryption the default.
3. To encrypt to someone you need their certificate. SampMail saves it automatically when they send you a signed message.

Signed or encrypted messages can't be scheduled for later, because the key is unlocked only while you are signed in.

### Moving mail from another provider

Mail settings → **Import from another server**: type the old server's IMAP address, your old address and password (or an app password for Gmail and Outlook). SampMail copies every folder in the background. The old password is kept encrypted only while the import runs, then deleted. Progress is shown under **Imports**.

## 4. Contacts, calendar, tasks and notes

Inside My Email the tabs **Mail, Contacts, Calendar, Tasks, Notes** switch between them.

- **Contacts**: add people with names, several emails and phone numbers, organisation, job title and birthday.
- **Calendar**: day, week and month views. Events can repeat and be all day. Invite people by email address.
- **Tasks**: a to-do list with due dates.
- **Notes**: plain notes kept in your mailbox's Notes folder, so they also appear in Apple Notes when your mailbox is added there.

### Sync with your phone and computer

Contacts, calendars and tasks use the standard CardDAV and CalDAV protocols:

- **iPhone and Mac**: Settings → Contacts (or Calendar) → Accounts → Add account → Other → Add CardDAV (or CalDAV) account. Server: the address shown under **Use on your phone** in the Contacts or Calendar tab. User: your mailbox address. Password: your mailbox password.
- **Android**: install DAVx⁵ and use the same server, user and password.
- **Thunderbird**: built-in CardDAV and CalDAV support.

## 5. Mail settings

Open **Mail settings** from My Email.

- **Signature**: write it once and choose whether it goes on new messages, replies and forwards, or both.
- **Automatic reply**: turn it on with a message, an optional first and last day, and how long to wait before replying to the same person again. A banner reminds you while it is on.
- **Rules**: sort incoming mail automatically. A rule looks at the sender, recipient, subject or another header and then moves it to a folder (made if it doesn't exist), forwards it (optionally keeping a copy), flags it, marks it read or deletes it. Rules run on the mail server, so they work even when you are not signed in.
- **S/MIME**: see section 3.
- **Mail app settings**: the IMAP, SMTP, CardDAV and CalDAV details for Outlook, Apple Mail, Thunderbird and phone mail apps.
- **Keep mail on this device**: saves recent mail in your browser so you can read it offline. Turn it off on shared computers.

## 6. Using SampMail on your phone and computer

- **Install as an app**: in Chrome, Edge or Safari, use **Install SampMail as an app** in Mail settings (or the browser's own install option). It opens in its own window and works offline for mail you've already opened.
- **Mail apps**: any IMAP mail app works with the settings shown in Mail app settings. Use the ports and encryption shown there.
- **Desktop and mobile apps**: SampMail desktop (Windows, Mac, Linux) and mobile apps are built from the same screens. Your admin will tell you when they are available for your organisation.

## 7. Shared inboxes

A shared inbox (support@, sales@) is one inbox a team works on together. Open **Shared inboxes**.

- Conversations show their **status** (open, pending, closed), who they are **assigned to** and **tags**.
- Open a conversation to read it, **reply** from the shared address, add an internal note the customer never sees, assign it to a colleague or close it.
- **Summarise with SampMail AI** writes a short summary of a long conversation.
- If an **AI employee** works on the inbox, its drafts appear on the conversation for you to approve, edit or reject. You can always **Write my own instead**.

## 8. Campaigns

A campaign is one email sent to many people who agreed to receive it. Open **Campaigns** (Professional mode).

1. **Lists and contacts**: import a CSV (email, name and any extra columns, which become fields you can use like `{{field_city}}`), or add people by hand. Each person's consent source is recorded.
2. **Segments**: save a filter such as "city is Mumbai and joined in the last 90 days".
3. **Create a campaign**: choose the list or segment, the sender, the subject and the content (write it or pick a template). Preview it on desktop, phone and dark mode.
4. **Personalise** with `{{first_name}}`, `{{name}}` and your own fields. Every campaign gets an unsubscribe link automatically.
5. **A/B test** (optional): two subjects or contents, sent to a sample first. SampMail picks the winner by open or click rate after the wait you set, or you pick it.
6. **Schedule**: now, at a time, or at the same local time in each person's own time zone.
7. **Forecast**: before you send, SampMail estimates how many will be delivered, opened and bounce, based on your past sends.
8. **Results**: delivered, opened, clicked, bounced, complained and unsubscribed, per version for A/B tests.

People who unsubscribe, bounce for good or mark mail as spam go on the **suppression list** and are never emailed again. DeliveryGuard holds a campaign by itself if bounces or complaints suddenly rise, and tells you why.

## 9. Automation

Automation runs steps by itself when something happens. Open **Automation**.

- **Triggers**: a person joins a list, or an event comes from one of your apps (for example `user.registered`).
- **Steps**: send an email, wait, check a condition (yes/no branches), set a contact field, end.
- Build it with the **drag-and-drop builder**, or **Describe the workflow** in plain words and SampMail drafts the steps for you to check.
- Test it, then switch it on. **History** shows every run and where each person is.

## 10. Templates

**Templates** holds designs for campaigns and app emails. The template studio lets you drag blocks (text, image, button, columns, divider, footer), set colours and fonts, preview on phone and desktop, and save versions you can return to.

## 11. AI Centre

All AI in SampMail runs on SampMail's own servers. Your mail is never sent to an outside AI company.

- **Writing assistant**: draft, shorten, make more polite or more formal.
- **Translate** between languages.
- **Documents**: upload a PDF, Word file, email or photo and **Summarise**, **Find details**, **Ask a question** or **Get the text**.
- **Search by meaning**: find mail about a topic even when the exact words differ.
- **AI Studio** (if your admin allows): build a small AI app with a form (inputs) and a result shape (outputs) that your team can run, or your own software can call.

Every AI answer is a suggestion. Check it before you send it.

## 12. Checking whether an email arrived

**Delivery Intelligence** (or **Check Email Delivery** on Home): search by recipient, subject or message id. Each message shows its steps with times, and if something went wrong it explains **what happened**, **why** and **what you can do** in plain language.

## 13. Your account settings and your data

**Settings** has:

- **Team** (if you are allowed to invite people).
- **Security**: change your password, turn on two-step sign-in, add passkeys, and see **where you're signed in** (end any session you don't recognise).
- **Language, interface mode, theme, text size and motion.**
- **Your data**:
  - **Download my data** saves a file with everything SampMail keeps about your account: your profile, organisations, sign-in sessions, passkeys, your activity in audit logs and your use of AI tools. (Mail in your mailbox is exported from My Email or any IMAP app.)
  - **Delete my account** removes your sign-in, sessions, passkeys and memberships straight away. Type your email address and password to confirm. If you are the only owner of an organisation, make someone else an owner first. Organisations keep their audit logs, which show your past actions under an anonymous id.

If a company emailed you through SampMail and you want to know what they hold about you or have it deleted, ask that company: they can export or erase your data from their Security screen.

## 14. Getting help

- **Help Centre** in the sidebar: guides for every task, with step-by-step tours.
- The **i** button on each screen.
- **Ctrl+K / ⌘K** to search for any action.
- Your organisation's admin for access, passwords and mailboxes.
