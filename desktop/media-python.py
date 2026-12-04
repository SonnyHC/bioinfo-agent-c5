"""Local PowerPoint reader and portable PDF/image fallback. No document macros execute."""
import base64
import csv
import io
import json
import os
import posixpath
import shutil
import subprocess
import sys
import xml.etree.ElementTree as ET
from contextlib import closing
from urllib.parse import unquote, urlsplit
from zipfile import BadZipFile, ZipFile

P = "http://schemas.openxmlformats.org/presentationml/2006/main"
A = "http://schemas.openxmlformats.org/drawingml/2006/main"
R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
C = "http://schemas.openxmlformats.org/drawingml/2006/chart"
PDF_HELP = "读取 PDF 需要本机 Python 安装 pypdfium2 和 Pillow。"
IMAGE_HELP = "读取图像需要本机 Python 安装 Pillow。"
OCR_HELP = "扫描页和图像文字需要本机安装 Tesseract OCR 及中文或英文语言包。"


def local(tag):
    return tag.rsplit("}", 1)[-1]


def part_xml(archive, name):
    with archive.open(name) as stream:
        root = ET.parse(stream).getroot()
    # Strict and Transitional OOXML have the same element structure here.
    for node in root.iter():
        for source, target in [
            ("http://purl.oclc.org/ooxml/presentationml/main", P),
            ("http://purl.oclc.org/ooxml/drawingml/main", A),
            ("http://purl.oclc.org/ooxml/drawingml/chart", C),
            ("http://purl.oclc.org/ooxml/officeDocument/relationships", R),
        ]:
            if node.tag.startswith("{" + source + "}"):
                node.tag = node.tag.replace(source, target, 1)
            key = "{" + source + "}id"
            if key in node.attrib:
                node.attrib["{" + target + "}id"] = node.attrib.pop(key)
    return root


def relationships(archive, part):
    directory, basename = posixpath.split(part)
    rels = posixpath.join(directory, "_rels", basename + ".rels")
    if rels not in archive.NameToInfo:
        return {}
    results = {}
    for rel in part_xml(archive, rels):
        raw = unquote(rel.get("Target", ""))
        url = urlsplit(raw)
        if rel.get("TargetMode") == "External" or not raw or url.scheme or url.netloc or "\\" in raw:
            continue
        target = posixpath.normpath(posixpath.join(directory, raw) if not raw.startswith("/") else raw[1:])
        if not target.startswith("../") and target in archive.NameToInfo:
            results[rel.get("Id")] = (rel.get("Type", "").split("/")[-1], target)
    return results


def paragraphs(shape):
    values = []
    for p in shape.iter("{" + A + "}p"):
        values.append("".join(
            (node.text or "") if node.tag == "{" + A + "}t" else "\n" if node.tag == "{" + A + "}br" else "\t"
            for node in p.iter() if node.tag in {"{" + A + "}t", "{" + A + "}br", "{" + A + "}tab"}
        ))
    return "\n".join(values).strip()


def chart_values(archive, target):
    """Read stored values from the chart part, including category and series labels."""
    chart = part_xml(archive, target)
    series = []
    for ser in chart.iter("{" + C + "}ser"):
        fields = []
        for child in ser:
            if local(child.tag) not in ["tx", "cat", "val", "xVal", "yVal", "bubbleSize"]:
                continue
            values = [v.text for v in child.iter("{" + C + "}v") if v.text]
            if values:
                fields.append(local(child.tag) + ": " + " | ".join(values))
        if fields:
            series.append("；".join(fields))
    return "\n".join(series)


def read_slide(archive, target):
    root = part_xml(archive, target)
    links = relationships(archive, target)
    blocks = []
    table_count = 0

    def shapes(parent):
        nonlocal table_count
        for shape in parent:
            kind = local(shape.tag)
            if kind == "grpSp":
                shapes(shape)
            elif kind in ["sp", "cxnSp"]:
                text = paragraphs(shape)
                if text:
                    blocks.append(text)
            elif kind == "graphicFrame":
                for table in shape.iter("{" + A + "}tbl"):
                    table_count += 1
                    buf = io.StringIO(newline="")
                    writer = csv.writer(buf, delimiter="\t", lineterminator="\n")
                    for row in table.findall("{" + A + "}tr"):
                        values = []
                        for cell in row.findall("{" + A + "}tc"):
                            values.append(paragraphs(cell))
                        writer.writerow(values)
                    blocks.append("表格 " + str(table_count) + "\n" + buf.getvalue().rstrip("\n"))
                for chart in shape.iter("{" + C + "}chart"):
                    link = links.get(chart.get("{" + R + "}id"))
                    if link and link[0] == "chart":
                        text = chart_values(archive, link[1])
                        if text:
                            blocks.append("图表数据\n" + text)
            elif kind == "pic":
                desc = next((n.get("descr") for n in shape.iter() if local(n.tag) == "cNvPr" and n.get("descr")), None)
                if desc:
                    blocks.append("图片说明：" + desc)

    tree = root.find(".//{" + P + "}spTree")
    if tree is not None:
        shapes(tree)
    return "\n\n".join(blocks)


def lid(query, count):
    return range(query["offset"], min(count, query["offset"] + query["limit"]))


def read_pptx(path, q):
    with ZipFile(path) as archive:
        main = next((target for kind, target in relationships(archive, "").values() if kind == "officeDocument"), "ppt/presentation.xml")
        links = relationships(archive, main)
        presentation = part_xml(archive, main)
        slides = []
        for item in presentation.findall(".//{" + P + "}sldIdLst/{" + P + "}sldId"):
            rid = item.get("{" + R + "}id")
            if rid not in links or links[rid][0] != "slide":
                raise ValueError("PPTX 的幻灯片目录不完整。")
            slides.append(links[rid][1])
        pages = [] if q["action"] == "inspect" else [
            {"number": i + 1, "method": "幻灯片文字与表格", "text": read_slide(archive, slides[i])}
            for i in lid(q, len(slides))
        ]
        return {"count": len(slides), "pages": pages}


def tesseract_text(image):
    command = shutil.which("tesseract")
    if not command and os.name == "nt":
        for env in ["ProgramFiles", "LOCALAPPDATA"]:
            candidate = os.path.join(os.environ.get(env, ""), "Tesseract-OCR", "tesseract.exe")
            if os.path.isfile(candidate):
                command = candidate
                break
    if not command:
        raise ValueError(OCR_HELP)
    installed = subprocess.run([command, "--list-langs"], capture_output=True, check=True, timeout=20).stdout.decode()
    langs = [lang for lang in ["chi_sim", "chi_tra", "eng"] if lang in installed.splitlines()]
    if not langs:
        raise ValueError(OCR_HELP)
    buf = io.BytesIO()
    image.save(buf, "PNG")
    proc = subprocess.run([command, "stdin", "stdout", "-l", "+".join(langs)], input=buf.getvalue(), capture_output=True, timeout=120)
    if proc.returncode:
        raise ValueError("Tesseract 未能识别本页图像。")
    return proc.stdout.decode("utf-8").strip()


def preview(image):
    from PIL import Image
    small = image.convert("RGB")
    for dim in [960, 720, 480, 300]:
        small.thumbnail((dim, dim), Image.Resampling.LANCZOS)
        buf = io.BytesIO()
        small.save(buf, "JPEG", quality=70)
        if buf.tell() <= 150000:
            return "data:image/jpeg;base64," + base64.b64encode(buf.getvalue()).decode("ascii")
    raise ValueError("本页缩略图编码失败。")


def portable_page(i, body, render, q, result):
    body = body.strip()
    method = "文字层" if body else "OCR"
    notice = None
    if not body or q["forceOCR"] or q["includeImage"]:
        image = render()
        if not body or q["forceOCR"]:
            try:
                extra = tesseract_text(image)
                if extra:
                    body = body + "\n" + extra if body else extra
                    if method == "文字层":
                        method = "文字层和 OCR"
            except ValueError as error:
                if not q["includeImage"]:
                    raise
                notice = str(error)
        if i == q["offset"] and q["includeImage"]:
            result["imageDataUrl"] = preview(image)
    result["pages"].append({"number": i + 1, "text": body, "method": method, "notice": notice})


def read_portable(path, q):
    try:
        from PIL import Image, ImageOps
    except ImportError:
        raise ValueError(IMAGE_HELP)
    result = {"pages": []}
    if q["kind"] == "image":
        with Image.open(path) as doc:
            count = getattr(doc, "n_frames", 1)
            result.update(count=count, dimensions=list(doc.size))
            if q["action"] != "inspect":
                for i in lid(q, count):
                    doc.seek(i)
                    def render():
                        frame = ImageOps.exif_transpose(doc).convert("RGB")
                        frame.thumbnail((2400, 2400))
                        return frame
                    portable_page(i, "", render, q, result)
        return result
    try:
        import pypdfium2 as pdfium
    except ImportError:
        pdfium = None
    if pdfium:
        with closing(pdfium.PdfDocument(path)) as doc:
            result["count"] = len(doc)
            if q["action"] != "inspect":
                for i in lid(q, len(doc)):
                    with closing(doc[i]) as page, closing(page.get_textpage()) as page_text:
                        def render():
                            scale = min(3, 2400 / max(page.get_size()))
                            with closing(page.render(scale=scale)) as bitmap:
                                return bitmap.to_pil().copy()
                        portable_page(i, page_text.get_text_bounded(), render, q, result)
        return result
    try:
        import pymupdf
    except ImportError:
        raise ValueError(PDF_HELP)
    with pymupdf.open(path) as doc:
        if doc.needs_pass:
            raise ValueError("此 PDF 已加密，请用密码解锁并另存后读取。")
        result["count"] = len(doc)
        if q["action"] != "inspect":
            for i in lid(q, len(doc)):
                page = doc[i]
                def render():
                    scale = min(3, 2400 / max(page.rect.width, page.rect.height))
                    bitmap = page.get_pixmap(matrix=pymupdf.Matrix(scale, scale), colorspace=pymupdf.csRGB, alpha=False)
                    return Image.frombytes("RGB", (bitmap.width, bitmap.height), bitmap.samples)
                portable_page(i, page.get_text(sort=True), render, q, result)
    return result


if __name__ == "__main__":
    try:
        q = json.loads(sys.argv[2])
        result = read_pptx(sys.argv[1], q) if q["kind"] == "pptx" else read_portable(sys.argv[1], q)
    except (KeyError, ET.ParseError, BadZipFile):
        result = {"error": "PPTX 压缩包或幻灯片结构无效，请在 PowerPoint 中重新保存。"}
    except Exception as error:
        result = {"error": str(error)}
    print(json.dumps(result, ensure_ascii=True))
