"""Static checks that keep the add-in, the installer and the website in step (they run on Linux; the MSI itself is built
and the add-in compiled against the SOLIDWORKS 2022 interop by solidworks.yml on Windows and Linux):

- the MSI registers the add-in class SOLIDWORKS loads (same CLSID and ProgID as the code), lists it in Tools > Add-Ins
  under the add-in's own title and description, and keeps the UpgradeCode so it upgrades KEVOS Bridge (up to 0.11) and
  CADOS for SOLIDWORKS (0.12.0 to 0.12.2) in place;
- what people read in Windows (the product, its publisher, the Start menu) says KEVOS CAD, while every id stays;
- the MSI's file name, the stable download name and the server's download link agree;
- the add-in's version can upgrade (higher than the last released 0.13.2);
- the mark the add-in and the Companion draw is the one the pages show (brand.py mark_svg);
- development signing (installer/sign-development.ps1, docs/BIZOMAT-DEV-SIGNING.md) signs every binary of the product's own
  that the MSI holds, then the MSI, with SHA-256, and never exports a private key; the repository holds no private
  key; the original installer backup is byte for byte what was released."""
import hashlib
import re
import subprocess
import xml.etree.ElementTree as ET
from pathlib import Path

from fastapi.testclient import TestClient

ROOT = Path(__file__).resolve().parents[1]
WXS = ROOT / "installer" / "KEVOS-Bridge.wxs"
ENTRY = (ROOT / "solidworks" / "src" / "Addin" / "Entry.cs").read_text()
NS = {"w": "http://wixtoolset.org/schemas/v4/wxs"}


def _const(name):
    return re.search(rf'public const string {name} = "([^"]*)";', ENTRY).group(1)


def test_msi_registers_the_add_in_solidworks_loads():
    tree = ET.parse(WXS).getroot()
    clsid = _const("ClassId")
    keys = {k.get("Key"): k for k in tree.iter("{%s}RegistryKey" % NS["w"])}
    addin = keys[r"SOFTWARE\SolidWorks\Addins\{" + clsid + "}"]
    vals = {v.get("Name"): v.get("Value") for v in addin.iter("{%s}RegistryValue" % NS["w"])}
    assert vals["Title"] == _const("Title") == "KEVOS CAD"
    assert vals["Description"] == _const("Description") and vals["Description"].startswith("KEVOS CAD:")
    assert vals[None] == "1"  # listed for every SOLIDWORKS version installed
    # the COM class SOLIDWORKS creates: CLSID -> InprocServer32 (mscoree) with the class, assembly and code base
    text = WXS.read_text()
    assert ("CLSID\\{" + clsid + "}") in text and 'Value="OpenSketch.Sw.SwAddin"' in text and _const("ProgIdName") == "OpenSketch.Sw.SwAddin"
    assert 'Name="CodeBase" Type="string" Value="file:///[#AddinDll]"' in text and "mscoree.dll" in text.lower()


def test_msi_is_kevos_cad_and_upgrades_every_earlier_version():
    root = ET.parse(WXS).getroot()
    pkg = root.find("w:Package", NS)
    assert pkg.get("Name") == "KEVOS CAD for SOLIDWORKS" and pkg.get("Manufacturer") == "KEVOS CAD"
    assert pkg.get("UpgradeCode") == "cef90528-e91b-42ae-9556-f70a612cb58f"  # never change: upgrades depend on it
    assert pkg.get("Scope") == "perMachine"
    assert "KEVOS Bridge" not in re.sub(r"<!--.*?-->", "", WXS.read_text(), flags=re.S)
    # everything people read: the product, publisher, messages, Apps entry, Start menu folder and shortcuts
    shown = [pkg.get("Name"), pkg.get("Manufacturer")]
    for tag, attrs in (("SummaryInformation", ("Description", "Manufacturer")), ("MajorUpgrade", ("DowngradeErrorMessage",)),
                       ("Launch", ("Message",)), ("Feature", ("Title",)), ("Shortcut", ("Name", "Description"))):
        shown += [e.get(a) for e in root.iter("{%s}%s" % (NS["w"], tag)) for a in attrs if e.get(a)]
    props = {p.get("Id"): p.get("Value") for p in root.iter("{%s}Property" % NS["w"])}
    shown += [props["ARPCOMMENTS"], props["ARPURLINFOABOUT"]]
    menu = next(d for d in root.iter("{%s}Directory" % NS["w"]) if d.get("Id") == "KevosMenu")
    shown.append(menu.get("Name"))
    assert menu.get("Name") == "KEVOS CAD" and props["ARPURLINFOABOUT"] == "https://kevos.com/"
    for text in shown:
        for old in ("CADOS", "JOGIN", "BIZOMAT", "bizomat", "CAD Automation", "OpenSketch"):
            assert old not in text, text
    names = {s.get("Id"): s.get("Name") for s in root.iter("{%s}Shortcut" % NS["w"])}
    assert names == {"StartCompanion": "KEVOS CAD Companion", "PairComputer": "Pair this computer with KEVOS CAD",
                     "Diagnostics": "KEVOS CAD diagnostics", "Unpair": "Remove this computer from KEVOS CAD"}


def test_the_ids_existing_installs_depend_on_are_unchanged():
    """The install folder, the registry keys, the Companion's Run value and its file name: an upgrade finds them."""
    text = WXS.read_text()
    platform = (ROOT / "solidworks" / "src" / "Companion" / "Platform.cs").read_text()
    run = re.search(r'const string RunName = "([^"]+)";', platform).group(1)
    assert run == "KEVOS Companion" and f'CurrentVersion\\Run" Name="{run}"' in text
    assert '<Directory Id="KevosDir" Name="KEVOS">' in text
    # the install folder keeps its id and name (it now holds the KEVOS CAD Engine's folder, engine)
    assert re.search(r'<Directory Id="INSTALLFOLDER" Name="Bridge"(\s*/>|>)', text)
    assert 'Key="SOFTWARE\\KEVOS\\Bridge"' in text and 'Source="$(var.Source)/KEVOS.Companion.exe"' in text
    assert 'Source="$(var.Source)/OpenSketch.Sw.dll"' in text and "{275256ff-b73a-4e4f-9ea8-842b6626d471}" in text
    assert re.search(r'public const string PipeName\(|PipeName\(string userSid\) => "KEVOS\.Bridge\."',
                     (ROOT / "solidworks" / "src" / "Core" / "Bridge2" / "Wire.cs").read_text())


def test_version_can_upgrade():
    props = (ROOT / "solidworks" / "Directory.Build.props").read_text()
    v = re.search(r"<Version>([\d.]+)</Version>", props).group(1)
    assert tuple(map(int, v.split("."))) > (0, 13, 2)  # the last BIZOMAT CAD Automation for SOLIDWORKS release
    assert "<Company>KEVOS CAD</Company>" in props and "<Product>KEVOS CAD for SOLIDWORKS</Product>" in props
    # the server still asks only for the versions each feature needs
    from opensketch import swbridge
    assert swbridge.version_tuple(v) >= (0, 10, 0)


def test_the_add_in_draws_the_mark_the_pages_show():
    """The add-in's and the Companion's K (Core/BrandArt.cs) is the pages' K (brand.py), and both are the favicon."""
    from opensketch import brand
    art = (ROOT / "solidworks" / "src" / "Core" / "BrandArt.cs").read_text()
    assert "Tile = 32f, TileRadius = 7f" in art
    k = "".join(re.findall(r'"([^"]+)"', re.search(r"KPath = (.+?);", art, re.S).group(1)))
    assert k == brand.K_PATH
    svg = brand.mark_svg()
    assert f'd="{brand.K_PATH}"' in svg and 'rx="7"' in svg and brand.MARK_ORANGE in svg
    assert f'd="{brand.K_PATH}"' in (ROOT / "opensketch" / "static" / "favicon.svg").read_text()
    xs = [float(v) for v in re.findall(r"[-\d.]+", k)]
    assert xs and all(0 <= v <= 32 for v in xs)
    # the K is centred on the tile
    assert abs((min(xs[0::2]) + max(xs[0::2])) / 2 - 16) < 0.1 and abs((min(xs[1::2]) + max(xs[1::2])) / 2 - 16) < 0.1
    assert "210, 68, 0" in art  # the KEVOS logo's orange, #d24400


def test_download_names_agree(tmp_path, monkeypatch):
    build = (ROOT / "installer" / "build.ps1").read_text()
    assert '"KEVOS-CAD-$Version-x64"' in build and "'KEVOS-CAD-x64.msi'" in build
    assert "BIZOMAT-CAD-Automation-x64.msi'" not in build and "CADOS-for-SOLIDWORKS" not in build
    # development signing looks for the file build.ps1 makes (the Windows installer test runs it)
    sign = (ROOT / "installer" / "sign-development.ps1").read_text()
    assert '$msiName = "KEVOS-CAD-$Version-x64$suffix.msi"' in sign and "'KEVOS-CAD-x64.msi'" in sign
    assert '$name = "KEVOS-CAD-$Version-x64"' in build
    monkeypatch.setenv("OPENSKETCH_DATA", str(tmp_path / "data"))
    monkeypatch.delenv("OPENSKETCH_INSTALLER_URL", raising=False)
    from opensketch import server
    r = TestClient(server.app).get("/download/solidworks", follow_redirects=False)
    assert r.status_code == 302 and r.headers["location"] == "https://kevos.com/downloads/KEVOS-CAD-x64.msi"
    assert 'msi_url = "https://kevos.com/downloads/$name"' in build, "the release record points where the file is published"
    # a release the operator published wins
    (tmp_path / "data").mkdir(exist_ok=True)
    (tmp_path / "data" / "bridge-release.json").write_text(
        '{"version": "0.14.0", "msi_url": "https://example.com/KEVOS-CAD-0.14.0-x64.msi", "sha256": "sha256:00"}')
    assert TestClient(server.app).get("/download/solidworks", follow_redirects=False).headers["location"] == \
        "https://example.com/KEVOS-CAD-0.14.0-x64.msi"


def test_the_download_needs_sign_in(tmp_path, monkeypatch):
    monkeypatch.setenv("OPENSKETCH_DATA", str(tmp_path / "data"))
    monkeypatch.setenv("OPENSKETCH_PASSWORD", "server-secret")
    from opensketch import accounts, server
    accounts.create_owner("owner@example.com", "Owner", "owner-pass-1")
    accounts.create_member("pat@example.com", "Pat", "given-pass-1")
    anon = TestClient(server.app)
    r = anon.get("/download/solidworks", follow_redirects=False)
    assert r.status_code == 303 and r.headers["location"] == "/login?next=/download/solidworks"
    assert anon.post("/login", data={"email": "pat@example.com", "password": "given-pass-1", "next": "/download/solidworks"},
                     follow_redirects=False).headers["location"] == "/download/solidworks"
    r = anon.get("/download/solidworks", follow_redirects=False)
    assert r.status_code == 302 and "KEVOS-CAD" in r.headers["location"]


def test_the_kevos_cad_icons_ship():
    """The KEVOS CAD mark: in the programs (Start menu, Apps list, taskbar, Explorer) and next to the add-in in Tools > Add-Ins."""
    import struct
    ico = (ROOT / "solidworks" / "src" / "Shared" / "kevos.ico").read_bytes()
    reserved, kind, count = struct.unpack("<HHH", ico[:6])
    assert (reserved, kind) == (0, 1)
    sizes = {(ico[6 + 16 * i] or 256) for i in range(count)}
    assert {16, 24, 32, 48, 256} <= sizes, sizes
    for proj in ("Companion/KEVOS.Companion.csproj", "App/OpenSketch.Sw.App.csproj"):
        assert "<ApplicationIcon>../Shared/kevos.ico</ApplicationIcon>" in (ROOT / "solidworks" / "src" / proj).read_text(), proj
    bmp = (ROOT / "solidworks" / "package" / "BIZOMAT.bmp").read_bytes()
    assert bmp[:2] == b"BM" and struct.unpack("<ii", bmp[18:26]) == (16, 16)
    assert "package/BIZOMAT.bmp" in (ROOT / "solidworks" / "build.sh").read_text()
    root = ET.parse(WXS).getroot()
    files = {f.get("Id"): f.get("Source") for f in root.iter("{%s}File" % NS["w"])}
    assert files["AddinIcon"] == "$(var.Source)/BIZOMAT.bmp"
    keys = {k.get("Key"): k for k in root.iter("{%s}RegistryKey" % NS["w"])}
    addin = keys[r"SOFTWARE\SolidWorks\Addins\{" + _const("ClassId") + "}"]
    vals = {v.get("Name"): v.get("Value") for v in addin.iter("{%s}RegistryValue" % NS["w"])}
    assert vals["Icon Path"] == "[#AddinIcon]"
    # the admin and per-user registrations set it too, when the bitmap is next to the add-in
    assert 'k.SetValue("Icon Path", icon)' in (ROOT / "solidworks" / "src" / "Addin" / "Entry.cs").read_text()
    assert (ROOT / "solidworks" / "src" / "App" / "Program.cs").read_text().count('k.SetValue("Icon Path", icon)') == 2


SIGN_DEV = ROOT / "installer" / "sign-development.ps1"


def test_development_signing_signs_every_own_binary_in_the_msi():
    sign = SIGN_DEV.read_text()
    build = (ROOT / "installer" / "build.ps1").read_text()
    own = re.search(r"\$OwnFiles = @\(([^)]*)\)", sign).group(1)
    own = set(re.findall(r"'([^']+)'", own))
    sources = {Path(f.get("Source")).name for f in ET.parse(WXS).getroot().iterfind(".//w:File", NS)}
    binaries = {n for n in sources if n.lower().endswith((".dll", ".exe"))}
    assert own == binaries, "every DLL and EXE the MSI installs is signed and checked (they are all BIZOMAT's own)"
    signed_by_build = set(re.findall(r"'([^']+\.(?:dll|exe))'", re.search(r"foreach \(\$f in ([^)]*)\) \{ Sign", build).group(1)))
    assert signed_by_build == binaries, "build.ps1 signs the same files before packaging"
    # SHA-256 digests, RFC 3161 SHA-256 timestamps, and a store certificate chosen by thumbprint
    assert "sign /fd sha256 @stamp @by" in build and "@('/tr', $Timestamp, '/td', 'sha256')" in build
    assert "@('/sha1', $CertThumbprint)" in build
    assert "never fall back to an unsigned build" in build
    # checks after signing: signtool verify with the default Authenticode policy, Windows' own check, the MSI's contents
    assert "verify /pa /v" in sign and "Get-AuthenticodeSignature" in sign and "msiexec.exe -ArgumentList '/a'" in sign
    assert "exit 1" in sign and "exit 0" in sign


def test_development_signing_never_exports_a_private_key():
    sign = SIGN_DEV.read_text()
    assert "-KeyExportPolicy NonExportable" in sign
    assert "-Type CodeSigningCert" in sign and "-HashAlgorithm SHA256" in sign and "-KeyLength 3072" in sign
    assert "Cert:\\CurrentUser\\My" in sign
    for bad in ("Export-PfxCertificate", "-Type PFX", ".pfx", "ToByteArray", "Export(", ".PrivateKey"):
        assert bad not in sign, bad
    # the only export is the public certificate (DER)
    assert re.findall(r"Export-Certificate [^\n]*", sign) == ["Export-Certificate -Cert $cert -FilePath $cerFile -Type CERT | Out-Null"]
    # trust is added for this Windows user on this computer only
    assert "Cert:\\CurrentUser\\Root" in sign and "LocalMachine\\Root | Out-Null" not in sign
    assert all(ord(c) < 128 for c in sign), "Windows PowerShell 5.1 reads a file without a BOM as ANSI"


def test_the_repository_holds_no_private_key():
    files = subprocess.run(["git", "ls-files", "-co", "--exclude-standard"], cwd=ROOT, capture_output=True, text=True, check=True).stdout.split()
    assert not [f for f in files if f.lower().endswith((".pfx", ".p12", ".pvk", ".snk"))]
    ignore = (ROOT / ".gitignore").read_text().split()
    assert {"*.pfx", "*.p12", "*.pvk", "installer/out/"} <= set(ignore)
    for f in files:
        if f.startswith(("backups/", "installer/")) and (ROOT / f).is_file():
            data = (ROOT / f).read_bytes()
            assert b"PRIVATE KEY" not in data, f


def test_the_original_installer_backup_is_what_was_released():
    found = sorted((ROOT / "backups" / "installer" / "original").glob("*/*.msi"))
    assert found, "the original installer is backed up"
    for msi in found:
        line = (msi.parent / (msi.name + ".sha256")).read_text("utf-8-sig").split()
        digest = hashlib.sha256(msi.read_bytes()).hexdigest()
        assert line == [digest, msi.name]
        assert digest in (msi.parent / "MANIFEST.md").read_text()
    assert "backups/** -text" in (ROOT / ".gitattributes").read_text(), "no line-ending conversion of backups"


def test_the_server_serves_an_installer_put_in_its_data_folder(tmp_path, monkeypatch):
    """On a self-hosted server the operator can put the MSI in the data folder, and the Download button gives it from
    there, to signed-in people only, with its SHA-256."""
    data = tmp_path / "data"
    monkeypatch.setenv("OPENSKETCH_DATA", str(data))
    for k in ("OPENSKETCH_INSTALLER_URL", "OPENSKETCH_PASSWORD", "OPENSKETCH_PUBLIC_URL", "OPENSKETCH_REDIRECT_HOSTS"):
        monkeypatch.delenv(k, raising=False)
    from opensketch import accounts, server
    accounts.create_owner("owner@example.com", "Owner", "owner-pass-1")
    accounts.create_member("pat@example.com", "Pat", "given-pass-1")
    anon = TestClient(server.app)
    # no file yet: the published addresses
    assert anon.post("/login", data={"email": "pat@example.com", "password": "given-pass-1", "next": "/"},
                     follow_redirects=False).status_code == 303
    r = anon.get("/download/solidworks", follow_redirects=False)
    assert r.status_code == 302 and r.headers["location"] == "https://kevos.com/downloads/KEVOS-CAD-x64.msi"
    r = anon.get("/download/solidworks.sha256", follow_redirects=False)
    assert r.status_code == 302 and r.headers["location"] == "https://kevos.com/downloads/KEVOS-CAD-x64.msi.sha256"
    # the file on the volume
    msi = bytes(range(256)) * 5000  # binary, not text: nothing may rewrite or decode it
    (data / "downloads").mkdir(parents=True)
    (data / "downloads" / "KEVOS-CAD-x64.msi").write_bytes(msi)
    digest = hashlib.sha256(msi).hexdigest()
    r = anon.get("/download/solidworks", follow_redirects=False)
    assert r.status_code == 200 and r.content == msi
    assert r.headers["content-type"] == "application/x-msi" and r.headers["x-content-sha256"] == digest
    assert 'filename="KEVOS-CAD-x64.msi"' in r.headers["content-disposition"]
    r = anon.get("/download/solidworks.sha256", follow_redirects=False)
    assert r.status_code == 200 and r.text == f"{digest}  KEVOS-CAD-x64.msi\n"
    # still only for people who are signed in
    for path in ("/download/solidworks", "/download/solidworks.sha256"):
        r = TestClient(server.app).get(path, follow_redirects=False)
        assert r.status_code == 303 and r.headers["location"].startswith("/login?next=")
    # an address the operator set wins over the file
    monkeypatch.setenv("OPENSKETCH_INSTALLER_URL", "https://example.com/x.msi")
    assert anon.get("/download/solidworks", follow_redirects=False).headers["location"] == "https://example.com/x.msi"


def test_the_installer_on_the_volume_is_served_whole_under_cad(tmp_path, monkeypatch):
    """Under a path prefix (https://example.com/cad: the prefix is taken off and HTML is rewritten) the MSI comes through
    byte for byte."""
    data = tmp_path / "data"
    monkeypatch.setenv("OPENSKETCH_DATA", str(data))
    for k in ("OPENSKETCH_INSTALLER_URL", "OPENSKETCH_PASSWORD"):
        monkeypatch.delenv(k, raising=False)
    monkeypatch.setenv("OPENSKETCH_PUBLIC_URL", "https://example.com/cad")
    from opensketch import accounts, server
    accounts.create_owner("owner@example.com", "Owner", "owner-pass-1")
    msi = b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1" + b'<a href="/x">' + bytes(range(256)) * 100
    (data / "downloads").mkdir(parents=True)
    (data / "downloads" / "KEVOS-CAD-x64.msi").write_bytes(msi)
    c = TestClient(server.app, base_url="https://example.com")
    assert c.post("/cad/login", data={"email": "owner@example.com", "password": "owner-pass-1", "next": "/"},
                  headers={"host": "example.com"}, follow_redirects=False).status_code == 303
    r = c.get("/cad/download/solidworks", headers={"host": "example.com"}, follow_redirects=False)
    assert r.status_code == 200 and r.content == msi
    # the pages link the checksum this server answers for, under /cad
    page = c.get("/cad/docs", headers={"host": "example.com"}).text
    assert 'href="/cad/download/solidworks.sha256"' in page and "downloads/KEVOS-CAD-x64.msi.sha256" not in page


# The only places an old product name may stay outside comments in the installer tooling: identifiers existing installs and
# computers depend on (file names, the existing development certificate's subject, the old product names an upgrade finds).
OLD_NAMES = re.compile(r"BIZOMAT|bizomat|CADOS|JOGIN|CAD Automation")
KEPT_IDENTIFIERS = ("'CN=BIZOMAT Development'", r"docs\BIZOMAT-DEV-SIGNING.md", "BIZOMAT.bmp", "'BIZOMAT-CAD-Automation-x64.msi'",
                    "'CADOS-for-SOLIDWORKS-x64.msi'", "BIZOMAT CAD Automation for SOLIDWORKS|CADOS for SOLIDWORKS")


def test_old_product_names_stay_out_of_what_people_read():
    """The signing report, the installer scripts' messages and the Windows file details (Explorer, SmartScreen) say KEVOS
    CAD; an old name survives only as one of the identifiers above."""
    scripts = sorted([*(ROOT / "installer").glob("*.ps1"), *(ROOT / "installer" / "engine").glob("*.py"),
                      *(ROOT / ".github" / "scripts").glob("*.ps1")])
    assert len(scripts) >= 6
    for path in scripts:
        for n, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
            code = line.split("#", 1)[0] if not line.lstrip().startswith("#") else ""
            rest = code
            for kept in KEPT_IDENTIFIERS:
                rest = rest.replace(kept, "")
            assert not OLD_NAMES.search(rest), f"{path.relative_to(ROOT)}:{n}: {line.strip()}"
    sign = (ROOT / "installer" / "sign-development.ps1").read_text(encoding="utf-8")
    assert '"KEVOS CAD for SOLIDWORKS: signing report"' in sign
    assert "-FriendlyName 'KEVOS CAD development code signing'" in sign
    assert "# KEVOS CAD development code-signing certificate" in sign
    # the existing certificate on the development computer is still found by its subject (never made again by a rename)
    assert "[string] $Subject = 'CN=BIZOMAT Development'," in sign
    # the details Windows shows for each binary: description (AssemblyTitle), product and company
    for proj in [*(ROOT / "solidworks").rglob("*.csproj"), ROOT / "solidworks" / "Directory.Build.props"]:
        if "/obj/" in proj.as_posix() or "/bin/" in proj.as_posix():
            continue
        for tag in ("AssemblyTitle", "Product", "Company", "Description", "Copyright"):
            for value in re.findall(rf"<{tag}>([^<]*)</{tag}>", proj.read_text(encoding="utf-8")):
                assert not OLD_NAMES.search(value) and "OpenSketch" not in value, f"{proj.relative_to(ROOT)}: <{tag}>{value}"
    titles = {p.stem: re.search(r"<AssemblyTitle>([^<]*)</AssemblyTitle>", p.read_text()).group(1)
              for p in (ROOT / "solidworks" / "src").glob("*/*.csproj") if "<AssemblyTitle>" in p.read_text()}
    assert titles["OpenSketch.Sw"] == "KEVOS CAD add-in for SOLIDWORKS"
    assert titles["KEVOS.Companion"] == "KEVOS CAD Companion"
    assert titles["OpenSketch.Sw.App"] == "KEVOS CAD for SOLIDWORKS, manual installation"
