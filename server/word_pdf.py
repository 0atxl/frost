"""Convert one checked DOCX snapshot. Only a completed PDF goes to stdout."""

import os
from pathlib import Path
import re
import resource
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
from xml.etree import ElementTree
from zipfile import BadZipFile, ZipFile
from zlib import error as CompressionError


TIMEOUT = 90
WORD_TYPE = "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"
PROFILE_SETTINGS = """<oor:items xmlns:oor="http://openoffice.org/2001/registry">
  <item oor:path="/org.openoffice.Office.Common/Security/Scripting">
    <prop oor:name="DisableMacrosExecution" oor:op="fuse"><value>true</value></prop>
    <prop oor:name="BlockUntrustedRefererLinks" oor:op="fuse"><value>true</value></prop>
  </item>
</oor:items>"""


def check_docx(source):
    # Writer can otherwise import arbitrary text renamed to .docx.
    try:
        with ZipFile(source) as archive:
            manifest = archive.getinfo("[Content_Types].xml")
            if manifest.file_size > 4 * 1024**2:
                raise ValueError("This document's package manifest exceeds 4 MiB.")
            with archive.open(manifest) as entry:
                parts = ElementTree.fromstring(entry.read(4 * 1024**2 + 1))
            for part in parts:
                if part.get("ContentType") == WORD_TYPE:
                    archive.getinfo(part.attrib["PartName"].lstrip("/"))
                    return
    except (BadZipFile, CompressionError, EOFError, LookupError, RuntimeError, ElementTree.ParseError):
        pass
    raise ValueError("Choose a readable, unencrypted Word (.docx) document.")


def run_writer(office, source, output, profile, limit):
    # The one-shot worker and all Writer subprocesses inherit this file limit.
    inherited = resource.getrlimit(resource.RLIMIT_FSIZE)
    maximum = min([limit] + [n for n in inherited if n != resource.RLIM_INFINITY])
    resource.setrlimit(resource.RLIMIT_FSIZE, (maximum, maximum))

    command = [office, "-env:UserInstallation=" + profile.as_uri(), "--headless",
               "--nologo", "--nodefault", "--norestore", "--infilter=Office Open XML Text",
               "--convert-to", "pdf:writer_pdf_Export", "--outdir", output, source]
    process = subprocess.Popen(
        command, cwd=source.parent, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL, start_new_session=True,
        env={**os.environ, "TMPDIR": str(source.parent), "SAL_USE_VCLPLUGIN": "svp"},
    )
    try:
        code = process.wait(timeout=TIMEOUT)
    except subprocess.TimeoutExpired:
        # The launcher can have a separate soffice.bin child.
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        process.wait()
        raise ValueError(f"LibreOffice exceeded the {TIMEOUT}-second limit for this document.") from None
    if code == -signal.SIGXFSZ:
        raise ValueError(f"LibreOffice exceeded the {maximum // 1024**2} MiB file size limit.")
    if code:
        raise ValueError("LibreOffice could not convert this document. Check that LibreOffice Writer can open it.")


def send_pdf(output, limit):
    try:
        fd = os.open(output, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
    except FileNotFoundError:
        raise ValueError("LibreOffice produced no PDF. Check that Writer is installed and can open this document.") from None
    with os.fdopen(fd, "rb") as pdf:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or not 0 < info.st_size <= limit:
            raise ValueError("LibreOffice produced an empty or oversized PDF.")
        header = pdf.read(5)
        pdf.seek(max(0, info.st_size - 1024))
        trailer = re.search(rb"startxref\s+(\d+)\s+%%EOF\s*\Z", pdf.read())
        if header != b"%PDF-" or not trailer or not 0 < int(trailer[1]) < info.st_size:
            raise ValueError("LibreOffice produced an incomplete PDF. Try a smaller document.")
        pdf.seek(0)
        shutil.copyfileobj(pdf, sys.stdout.buffer)


def convert(limit):
    office = shutil.which("libreoffice") or shutil.which("soffice")
    if not office:
        raise ValueError("Word to PDF needs LibreOffice Writer. Install it on this computer and reopen Convert.")
    with tempfile.TemporaryDirectory(prefix="frost-word-") as directory:
        root = Path(directory).resolve()
        source = root / "document.docx"
        with source.open("xb") as staged:
            shutil.copyfileobj(sys.stdin.buffer, staged)
        check_docx(source)
        output = root / "output"
        output.mkdir()
        profile = root / "profile"
        (profile / "user").mkdir(parents=True)
        (profile / "user" / "registrymodifications.xcu").write_text(PROFILE_SETTINGS, encoding="utf-8")
        run_writer(office, source, output, profile, limit)
        send_pdf(output / "document.pdf", limit)


if __name__ == "__main__":
    os.umask(0o077)
    try:
        convert(int(sys.argv[1]))
    except (OSError, ValueError) as error:
        sys.exit(str(error))
