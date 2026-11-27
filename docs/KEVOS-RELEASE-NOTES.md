# KEVOS CAD for SOLIDWORKS release notes (JOGIN CAD for SOLIDWORKS in 0.14.0, BIZOMAT CAD Automation for SOLIDWORKS in
0.13, CADOS for SOLIDWORKS in 0.12, KEVOS Bridge up to 0.11)

## 0.15.0 (KEVOS CAD for SOLIDWORKS)

- KEVOS CAD: Tools > Add-Ins lists **KEVOS CAD**, with the **KEVOS CAD** tab, menu and task pane; the tray app is
  **KEVOS CAD Companion**; Windows lists **KEVOS CAD for SOLIDWORKS** by KEVOS CAD; the Start menu folder is KEVOS CAD.
  The earlier **JOGIN CAD**, **BIZOMAT**, **CADOS** and **KEVOS** tabs are removed from SOLIDWORKS when it starts.
- The KEVOS K in the logo's orange on a light tile, in SOLIDWORKS, the tray and the programs; buttons and links in
  kevos.com's colours.
- The service is https://kevos.com: the Companion's pairing window and the add-in's direct link suggest it when no
  address was set. A computer paired with another service keeps that address: nothing moves by itself. To use KEVOS
  CAD, pair it again (Start menu > Pair this computer with KEVOS CAD).
- Connect and Disconnect in the Companion's tray menu. Disconnected, the computer sends nothing to the service; a
  command that is running finishes first and its result is delivered.
- Fewer needless wake-ups of the service: after a network error the Companion and the add-in keep their session and
  try again with a growing wait (up to 60 s), instead of signing in again each time.
- The installer is `KEVOS-CAD-<version>-x64.msi` (also `KEVOS-CAD-x64.msi`). It upgrades every earlier version in
  place: the UpgradeCode, the COM class ids, the install folder, the registry keys, the Companion's file name and Run
  entry, and each person's settings, key and pairing are unchanged.

## 0.14.0 (JOGIN CAD for SOLIDWORKS, built in CI only)

- The product named JOGIN CAD, separated from BIZOMAT; the installer `JOGIN-CAD-<version>-x64.msi`.

## 0.13.2 (BIZOMAT CAD Automation for SOLIDWORKS)

- The direct link works with https://bizomat.ai/cad. Inside SOLIDWORKS, .NET Framework offered only TLS 1.0, which
  bizomat.ai refuses, so Connect failed with "Authentication failed because the remote party has closed the transport
  stream". The add-in and the Companion now add TLS 1.2 when Windows would not offer it; the Windows default is kept
  where it is set. This matters when the Companion cannot run, for example when Smart App Control blocks it.

## 0.13.1 (BIZOMAT CAD Automation for SOLIDWORKS)

- Pause and resume take effect at once. The Companion now tells CAD Automation as soon as you pause or resume it,
  instead of after its next check-in, which could take up to 25 seconds. Before, the AI's commands could be refused as
  paused for that long after you resumed.
- Install it over 0.13.0 or any earlier version: it upgrades in place, and the computer stays paired with its settings
  kept. CI installs 0.13.0, upgrades it to this version and checks both (`.github/scripts/test-upgrade.ps1`).
- Download for SOLIDWORKS gives the development-signed build since 15 Nov 2026. Only BIZOMAT's development computer
  trusts its certificate, so on other computers Windows shows an unknown publisher until the installer is signed with
  a commercial certificate.

## 0.13.0 (BIZOMAT CAD Automation for SOLIDWORKS)

- New names, in BIZOMAT's style: the add-in is **BIZOMAT CAD Automation** (Tools > Add-Ins, the **BIZOMAT** tab, menu
  and task pane), the tray app is **BIZOMAT Companion**, and Windows lists **BIZOMAT CAD Automation for SOLIDWORKS**
  by BIZOMAT. The Start menu folder is BIZOMAT: BIZOMAT Companion, Pair this computer with CAD Automation, CAD
  Automation diagnostics, Remove this computer from CAD Automation.
- The new BIZOMAT logo everywhere: a B whose lower counter is a teal forward arrow (work that moves on by itself), on
  a navy tile. It is the Companion's tray icon (with its status dot), the add-in's tab, toolbar and task pane, the
  programs' icon (Start menu, Apps list, taskbar, Explorer) and, new, the add-in's icon in Tools > Add-Ins. The old
  KEVOS and CADOS tabs are removed when found.
- A clear file name: **BIZOMAT-CAD-Automation-x64.msi** (and `BIZOMAT-CAD-Automation-<version>-x64.msi` per release).
  The 0.12 name, `CADOS-for-SOLIDWORKS-x64.msi`, is still published as a copy so links already given out keep working.
- A computer paired with an earlier address of CAD Automation (cados.kevos.com, cados.fly.dev, cad.bizomat.ai) moves to
  https://bizomat.ai/cad when the Companion starts, and stays paired: the same server, the same pairing.
- Install it over any earlier version: it upgrades CADOS for SOLIDWORKS and KEVOS Bridge in place. Every id stays (the
  COM classes, files, pipe, keys, registry and data folders), so the computer stays paired and its settings stay.

## 0.12.3 (CADOS for SOLIDWORKS; test build)

- CAD Automation's address is https://bizomat.ai/cad. The Companion's pairing window suggests it when no address
  was set, the task pane links there until the computer is paired, and the installer's help link opens its
  documentation. Computers paired with https://cados.kevos.com keep that address and keep working.
- Uninstalling removes the add-in's and the launcher's COM registration completely (0.12.2 left two empty keys).

## 0.12.2 (CADOS for SOLIDWORKS; test build)

- Pair with your CADOS email and password: the pairing window takes the same email and password you sign in to
  CADOS with, and adds the computer at once (the password is sent once and kept nowhere). Leaving them empty keeps the
  browser step.
- The Companion speaks of your CADOS account ("CADOS address", "Pause CADOS").

## 0.12.1 (CADOS for SOLIDWORKS; test build)

- The task pane, toolbar icons and links use the KEVOS colours of kevos.com (accent #c2410c, ink #1c1b19, paper
  #fbfaf7). No change to commands or the link.

## 0.12.0 (CADOS for SOLIDWORKS; test build, see the test report)

- **CADOS by KEVOS.** The add-in is listed in Tools > Add-Ins as **CADOS**; its CommandManager tab, toolbar and menu
  are **CADOS** (the old KEVOS tab is removed when found). The installer is **CADOS for SOLIDWORKS**
  (`CADOS-for-SOLIDWORKS-<version>-x64.msi`, and `CADOS-for-SOLIDWORKS-x64.msi` on the latest build); it upgrades
  KEVOS Bridge 0.11 in place (same UpgradeCode), keeping settings and pairing.
- **CADOS task pane** in SOLIDWORKS: connection state, Connect / Disconnect, prompts to copy into your AI assistant,
  the confirmation setting, live activity, and links to the dashboard, documentation, troubleshooting, the Companion
  and the log.
- The confirmation window is **CADOS: confirm**. Messages from the add-in and the Companion name CADOS.
- The Companion's pairing window suggests `https://cados.kevos.com` when no address was set.
- Website: **Download CADOS for SOLIDWORKS** (`/download/solidworks`), the installation guide, system requirements and
  supported SOLIDWORKS versions.

Kept: COM ids and ProgIDs, the per-user installer, the direct link, the launcher macro (fallback only), every tool.

Known limits: not yet run in a real SOLIDWORKS (test report section 4); the MSI is unsigned until a signing service
is connected.


## 0.11.0 (first KEVOS Bridge release; test build, see the test report)

Install once, register once, then: open SOLIDWORKS and ask your AI app. No command prompt, no macro, no address or
key to paste.

New:
- **KEVOS Companion** (`KEVOS.Companion.exe`): a tray app that starts with Windows, registers the computer (pairing
  with a short code on the KEVOS website), keeps the signed link to the KEVOS server, reconnects by itself, detects
  SOLIDWORKS and the add-in, can pause, checks for verified updates, and writes diagnostics.
- **Registered computers** on the server: several per account, each with its own key; choose with `device=`, a
  default, or automatically when only one has SOLIDWORKS open. Home page section **Your computers**.
- **Protocol 2** (`docs/BRIDGE-PROTOCOL.md`): signed commands and device requests, acknowledgments, progress,
  results with chunked files, cancellation, expiry, at-most-once execution, heartbeats.
- **Add-in 0.11.0**: KEVOS menu, toolbar and CommandManager tab; status of the Companion and computer; connects to the
  Companion by itself (starting it when needed); document events; refuses to run inside an open dialog; asks the
  person before destructive changes; long batches, feature lists and drawing edits can be cancelled between steps.
- **Tools**: `sw_list_devices`, `sw_command_status`, `sw_cancel_command`; every SOLIDWORKS tool takes `device`;
  errors carry `error_code`.
- **Installer**: one signed MSI (WiX) for all users, upgrade, repair and uninstall that keep settings and CAD files;
  CI builds it on Windows.

Kept: every existing tool, its arguments and results; the direct add-in link (address and key) and the launcher
macro as fallbacks; the add-in's COM ids, so existing registrations keep working.

Changed: the add-in's title in Tools > Add-Ins is now KEVOS; its menu is Tools > KEVOS.

Known limits: not yet run in a real SOLIDWORKS or on Windows by the build (see `docs/KEVOS-TEST-REPORT.md`);
ChatGPT and Grok connectors not yet tried; MCP progress notifications are not sent (progress is in
`sw_command_status`); SOLIDWORKS run as administrator is not supported.
