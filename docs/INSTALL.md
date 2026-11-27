# JOGIN CAD installation guide

JOGIN CAD is an independent AI-powered CAD automation and SOLIDWORKS MCP service. Your AI assistant (Claude, ChatGPT or
another MCP client) asks JOGIN CAD for a part, a change or a check; JOGIN CAD checks the work with its own CAD kernel and
hands it to SOLIDWORKS on your computer, which builds native, editable features in your own files.

- Service address: **https://msp.kevinjogincom.workers.dev**
- AI connector address: **https://msp.kevinjogincom.workers.dev/mcp**

## How it fits together

| Where | Part | What it does |
| --- | --- | --- |
| Your AI app | The JOGIN CAD connector | Sends your request to JOGIN CAD's tools, after you sign in once. |
| Cloudflare | JOGIN CAD service (Worker `msp` and its server) | Signs you in, knows your computers, checks every sketch and feature, routes each command. Starts when there is work and sleeps when there is none. |
| Your Windows computer | JOGIN CAD Companion | A small tray app. Keeps one outgoing, signed connection to the service and hands commands to SOLIDWORKS. |
| Your Windows computer | JOGIN CAD add-in | Runs each command in SOLIDWORKS, with your licence and your files. |

Nothing connects in to your computer. It needs no open port, no tunnel and no local server.

## 1. Before you start

- Windows 10 or 11, 64-bit, with .NET Framework 4.8 (part of current Windows).
- SOLIDWORKS 2022 or newer, licensed, on the same computer.
- Administrator approval once, to install.
- A JOGIN CAD account: an invitation from the service's owner, or open sign-up if the owner turned it on.
- An AI app that supports custom MCP connectors (remote servers with OAuth). Check your plan: some plans allow
  read-only connectors only.
- Save your work and close SOLIDWORKS before you install.

## 2. Create your account

1. Open the invitation link you were sent, or https://msp.kevinjogincom.workers.dev and choose Get started.
2. Enter your name, email and a password. A strong password is filled in for you: keep it in your password manager,
   or choose your own.
3. You arrive at Home, which shows your setup steps and their status.

The first visit after a quiet period can take up to a minute while the service starts. That is normal.

## 3. Install JOGIN CAD for SOLIDWORKS

1. On the SOLIDWORKS page (signed in), choose Download for SOLIDWORKS. You get `JOGIN-CAD-x64.msi`.
2. Optional: compare its checksum with the one on the same page (Installer checksum).
3. Run the file and follow the steps. Approve the administrator prompt.

The installer puts the add-in and the Companion in place, registers the add-in for every SOLIDWORKS version on the
computer and starts the Companion at every Windows sign-in. It upgrades an earlier version in place (BIZOMAT CAD
Automation, CADOS or KEVOS Bridge for SOLIDWORKS): your settings, add-in key and pairing are kept.

If Windows says the file is blocked: the installer is not yet signed with a commercial certificate. Windows Smart App
Control and some company policies block unsigned programs; do not turn protection off. Ask your administrator, or use a
computer where the policy allows it, until the signed installer is published.

## 4. Pair the computer

1. The pairing window opens after installing (or Start menu > JOGIN CAD > Pair this computer with JOGIN CAD).
2. The address is `https://msp.kevinjogincom.workers.dev`. Leave it as it is.
3. Either enter your JOGIN CAD email and password in the window, or leave them empty and choose Pair: your browser
   opens, you sign in, check the code matches and choose Add this computer.
4. The window says this computer is added. The Companion's tray icon shows its state.

A computer paired with an earlier service keeps that service's address until you pair it here.

## 5. Check SOLIDWORKS

1. Start SOLIDWORKS.
2. Open Tools > Add-Ins. Tick **JOGIN CAD** under Active Add-ins and Start Up, then OK.
3. The **JOGIN CAD** tab, menu and task pane appear. The task pane shows the connection state.

The SOLIDWORKS page of the service lists your computer as online with its SOLIDWORKS version.

## 6. Connect your AI assistant

Use the address **https://msp.kevinjogincom.workers.dev/mcp**. Never use a local address (127.0.0.1) in an AI app.

Claude: Settings > Connectors > Add custom connector. Name it JOGIN CAD, paste the address, then Connect and sign in
with your JOGIN CAD account. Choose Allow on the JOGIN CAD page.

ChatGPT: add a custom MCP server or connector (the menu name depends on your plan and workspace), paste the address,
choose OAuth, then sign in and choose Allow.

Other MCP clients: the same address, OAuth 2.1 sign-in. A client that cannot sign in can use your private address
(Settings in JOGIN CAD, Private address). Treat that address like a password.

## 7. Verify

In a new chat with JOGIN CAD selected, send:

> Check the JOGIN CAD connection to SOLIDWORKS. Report the SOLIDWORKS version, the add-in version and the open
> documents. Do not change anything.

Then, once, the self test:

> Run the SOLIDWORKS self test, all three stages.

It makes test parts, an assembly and a drawing in `Documents\OpenSketch\selftest` and reports each step as ok, check or
failed. Some AI apps end a tool call after 60 seconds; if a stage stops there, run the stages one at a time.

## 8. Everyday use

1. Sign in to Windows (the Companion starts by itself) and open SOLIDWORKS.
2. Ask your assistant. Start with a read-only review, then give clear modelling instructions with dimensions.
3. Check the result in SOLIDWORKS and save when you are satisfied. A change that deletes or replaces something asks for
   your approval in SOLIDWORKS first.

Pause from the Companion's tray menu (Pause JOGIN CAD) to stop all AI work on this computer at once.

## 9. Moving from the earlier local setup

If this computer ran the earlier setup (a local Python server on port 8000, an ngrok tunnel and the CommandHub
autostart helper), keep it until steps 2 to 7 above work, then remove it in this order:

1. Run `STOP-BACKGROUND.cmd` in the CommandHub-Autostart folder, then `REMOVE-AUTOSTART.cmd`. This stops and removes the
   two scheduled tasks and deletes the helper's saved password. Your project folder and data stay.
2. In the AI app, remove the old connector that used the ngrok address, and keep the JOGIN CAD one.
3. Optional: uninstall ngrok and remove its saved credential (`ngrok config edit`).
4. Keep a copy of the earlier data folder (normally `%USERPROFILE%\opensketch-data`) until you no longer need it. Its
   accounts and keys can be brought into JOGIN CAD by the service's owner (cloudflare/mcp/README.md).

The add-in from the earlier ZIP (OpenSketchSW.exe, Install for me) is replaced by the installer. Do not run the old
"Install for me" after installing: it would register the older add-in for your user.

## 10. Troubleshooting

| What you see | What to do |
| --- | --- |
| The service page takes a while, or says it is starting | Wait up to a minute: it starts when there is work. Then reload. |
| Tray icon: not registered | Pair the computer (step 4). |
| Tray icon: offline, or Companion not running | Start JOGIN CAD Companion from the Start menu. In its menu, tick Start with Windows. |
| Companion blocked by Windows ("An Application Control policy has blocked this file") | Smart App Control or a company policy blocks unsigned programs. Ask your administrator; do not turn protection off. |
| No JOGIN CAD tab in SOLIDWORKS | Tools > Add-Ins, tick JOGIN CAD under Active and Start Up. Do not run SOLIDWORKS as administrator. |
| AI app: SOLIDWORKS not connected | Open SOLIDWORKS, check the tray icon, then ask again. After a quiet period the first request waits up to 30 s for the computer to reconnect. |
| AI app: sign-in fails or the connector shows no tools | Remove the connector and add it again with the address in step 6. Check your plan allows custom connectors. |
| AI app: JOGIN CAD is paused | Tray > Resume JOGIN CAD. |
| A modelling step fails | Read the error, check the open document, and ask the assistant to inspect before changing. |

Logs: Companion `%LOCALAPPDATA%\KEVOS\Bridge\logs`; add-in `%LOCALAPPDATA%\OpenSketch\SolidWorks\log.txt` (task pane,
Copy the add-in log). Diagnostics: Start menu > JOGIN CAD > JOGIN CAD diagnostics. Check logs for file names before
sharing them.

## 11. Security and privacy

- The computer only makes outgoing HTTPS connections. Each request it sends is signed with a key made on the computer,
  which never leaves it; each command from the service is signed and checked before SOLIDWORKS runs it.
- AI apps sign in with OAuth; you can disconnect any of them on the CAD Assistant page.
- The service keeps your account, your computers, your AI connections and a short command history. Your SOLIDWORKS
  files stay on your computer. See the Privacy page of the service.
- Your AI app receives what the tools return (feature lists, measurements, preview images), under its own terms.

## 12. Update and remove

- Update: install the newer `JOGIN-CAD-x64.msi`. Settings, key and pairing are kept.
- Remove this computer from your account: Start menu > JOGIN CAD > Remove this computer from JOGIN CAD.
- Uninstall: Windows Settings > Apps > JOGIN CAD for SOLIDWORKS > Uninstall. Your CAD files are never touched.

## Reference

| Item | Value |
| --- | --- |
| Service | https://msp.kevinjogincom.workers.dev |
| AI connector (OAuth) | https://msp.kevinjogincom.workers.dev/mcp |
| Installer | `JOGIN-CAD-x64.msi` (Download for SOLIDWORKS, signed in) |
| Add-in in SOLIDWORKS | Tools > Add-Ins > JOGIN CAD |
| Install folder | `C:\Program Files\KEVOS\Bridge` (keeps its earlier name) |
