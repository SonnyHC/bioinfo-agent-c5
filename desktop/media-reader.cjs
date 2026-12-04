const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { promisify } = require('node:util');
const { discoverEnvironments, interpreterEnvironment } = require('./runner-environments.cjs');

const execute = promisify(execFile);
const imageTypes = new Set(['.png', '.jpg', '.jpeg', '.webp', '.tif', '.tiff', '.bmp', '.gif', '.heic', '.heif', '.avif', '.jp2']);
const names = {pdf:'PDF', pptx:'PowerPoint', image:'图像'};
const units = {pdf:'页', pptx:'张幻灯片', image:'帧'};
const recentPages = new Map();

function remember(key, page) {
  if (page.pages[0].text.length > 100000) return;
  recentPages.set(key, page);
  if (recentPages.size > 64) recentPages.delete(recentPages.keys().next().value);
}

async function cachedPage(revision, directory, offset) {
  const key = revision + ':' + offset;
  const recent = recentPages.get(key);
  if (recent || !directory) return recent;
  try {
    const saved = JSON.parse(await fs.readFile(path.join(directory, offset + '.json'), 'utf8'));
    if (Number.isSafeInteger(saved.count) && saved.count > offset && saved.pages?.length === 1 &&
        saved.pages[0].number === offset + 1 && typeof saved.pages[0].text === 'string') {
      remember(key, saved);
      return saved;
    }
  } catch { /* Missing or incomplete indexes are rebuilt from the original. */ }
}

async function savePage(revision, directory, entry, count, dimensions) {
  if (entry.notice) return;
  const offset = entry.number - 1;
  const saved = {count, dimensions, pages:[entry]};
  remember(revision + ':' + offset, saved);
  if (!directory) return;
  const temporary = path.join(directory, randomUUID() + '.tmp');
  try {
    await fs.writeFile(temporary, JSON.stringify(saved), {flag:'wx',mode:0o600});
    await fs.rename(temporary, path.join(directory, offset + '.json'));
  } catch {
    // The page is still available if local storage is full or read-only.
    await fs.unlink(temporary).catch(() => {});
  }
}

function pageLocator(kind, number) {
  return kind === 'pptx' ? '幻灯片 ' + number : kind === 'pdf' ? '第 ' + number + ' 页' : '图像第 ' + number + ' 帧';
}

function optionsFor(filename, query) {
  const extension = path.extname(filename).toLowerCase();
  const kind = extension === '.pdf' ? 'pdf' : ['.pptx', '.pptm', '.ppsx'].includes(extension) ? 'pptx' : imageTypes.has(extension) ? 'image' : undefined;
  if (!kind) throw Error('此格式需要先另存为 PDF、PPTX 或常用图像格式。');
  const action = query.action ?? 'read';
  const region = typeof query.region === 'string' ? query.region.trim() : '';
  const range = region && !/^ocr$/i.test(region)
    ? /^(?:(?:page|slide|frame)\s*[:#]?\s*|第\s*)?(\d+)(?:\s*[-–至]\s*(\d+))?\s*(?:张幻灯片|页|帧)?$/i.exec(region)
    : undefined;
  if (region && !range && !/^ocr$/i.test(region)) throw Error('请提供页码或范围，例如 2 或 2-4。');
  const first = range ? Number(range[1]) : 1;
  const last = range ? Number(range[2] ?? range[1]) : undefined;
  if (!Number.isSafeInteger(first) || first < 1 || (last != null && (!Number.isSafeInteger(last) || last < first))) throw Error('页码范围无效。');
  const cursor = query.offset ?? 0;
  if (!['inspect', 'read', 'search'].includes(action) || !Number.isSafeInteger(cursor) || cursor < 0) throw Error('请使用有效的媒体读取方式和页码位置。');
  const offset = Math.max(cursor, first - 1);
  if (action === 'search' && (typeof query.query !== 'string' || !query.query.trim())) throw Error('请提供要查找的文字。');
  if (query.limit != null && (!Number.isSafeInteger(query.limit) || query.limit < 1)) throw Error('每次读取数须为正整数。');
  // Bound work per call; all remaining pages have a continuation cursor.
  if (last != null && offset >= last) throw Error('当前位置超过指定页码范围。');
  const limit = Math.min(query.limit ?? (action === 'search' ? 8 : 1), action === 'search' ? 24 : 8, last == null ? Infinity : last - offset);
  return {kind, action, offset, limit, last, includeImage:query.includeImage === true && action === 'read' && kind !== 'pptx', forceOCR:/^ocr$/i.test(region)};
}

async function subprocessResult(file, args, signal, env) {
  const {stdout} = await execute(file, args, {signal, cwd:__dirname, windowsHide:true, encoding:'utf8', maxBuffer:32 * 1024 * 1024, env});
  const result = JSON.parse(stdout.trim());
  if (result.error) throw Error(result.error);
  return result;
}

let interpreters;
async function pythonCandidates() {
  const venv = path.join(__dirname, '..', '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python3');
  const local = [];
  for (const executable of [process.env.BIOINFO_READER_PYTHON, venv]) {
    if (executable && path.isAbsolute(executable) && await fs.access(executable).then(() => true, () => false)) local.push({executable,language:'python'});
  }
  return [...local, ...(await discoverEnvironments()).filter(x => x.language === 'python').sort((a, b) => Number(Boolean(a.prefix)) - Number(Boolean(b.prefix)))];
}

async function loadBatch(filename, opt, signal) {
  const args = [filename, JSON.stringify(opt)];
  if (process.platform === 'darwin' && opt.kind !== 'pptx') {
    return subprocessResult('/usr/bin/osascript', ['-l','JavaScript',path.join(__dirname,'media-macos.cjs'), ...args], signal);
  }
  interpreters ??= pythonCandidates().catch(error => { interpreters = undefined; throw error; });
  const available = await interpreters;
  let dependency;
  for (const runtime of available) {
    signal?.throwIfAborted();
    try {
      // Keep the trusted helper directory as cwd, ignore PYTHONPATH, and allow
      // dependencies installed into this interpreter's user site.
      return await subprocessResult(runtime.executable, ['-E','-B',path.join(__dirname,'media-python.py'), ...args], signal, await interpreterEnvironment(runtime));
    } catch (error) {
      if (!error.message.includes('需要本机 Python 安装') && error.code !== 'ENOENT') throw error;
      dependency = error;
    }
  }
  if (dependency) throw dependency;
  throw Error('请在本机配置 Python 3 并重新打开桌面端。PPTX 使用 Python 标准库，PDF 与图像可安装 pypdfium2、Pillow，OCR 需要 Tesseract。');
}

function searchLines(text, needle) {
  const matches = [];
  for (const line of text.split(/\r\n?|\n/)) {
    if (line.toLocaleLowerCase().includes(needle)) matches.push(line);
  }
  return matches;
}

async function readMedia(filename, query = {}, signal, indexRoot) {
  signal?.throwIfAborted();
  filename = path.resolve(filename);
  const display = path.basename(query.fileName || filename);
  const opt = optionsFor(display, query);
  const file = await fs.stat(filename);
  const revision = JSON.stringify([filename, file.size, file.mtimeMs, opt.kind, opt.forceOCR]);
  let directory = indexRoot && path.join(indexRoot, createHash('sha256').update('v1' + revision).digest('hex'));
  // Prepare before parsing. A data library deleted during OCR stays deleted.
  if (directory) {
    try { await fs.mkdir(directory, {recursive:true,mode:0o700}); }
    catch { directory = undefined; }
  }
  const first = !opt.includeImage && await cachedPage(revision, directory, opt.offset);
  let cached;
  if (first && opt.action === 'inspect') cached = first;
  else if (first) {
    const pages = await Promise.all(Array.from({length:Math.min(opt.limit, first.count - opt.offset)}, async (_, i) =>
      i ? (await cachedPage(revision, directory, opt.offset + i))?.pages[0] : first.pages[0]));
    if (pages.every(Boolean)) cached = {...first, pages};
  }
  const data = cached || await loadBatch(filename, opt, signal);
  signal?.throwIfAborted();
  const count = data.count;
  if (!Number.isSafeInteger(count) || count < 0 || !Array.isArray(data.pages)) throw Error('本机媒体读取器返回了无效内容。');
  const dimension = data.dimensions?.length === 2 ? '，' + data.dimensions.join(' × ') + ' 像素' : '';
  if (opt.action === 'inspect' || !count) {
    return {text:names[opt.kind] + '，共 ' + count + ' ' + units[opt.kind] + dimension + '。', location:display, totalPages:count, offset:opt.offset, nextOffset:null, dimensions:data.dimensions};
  }
  if (opt.offset >= count) throw Error('该位置已超出文档范围，共 ' + count + ' ' + units[opt.kind] + '。');
  const blocks = [];
  const locations = [];
  const needle = opt.action === 'search' ? query.query.trim().toLocaleLowerCase() : '';
  if (!cached) await Promise.all(data.pages.map(page => savePage(revision, directory, page, count, data.dimensions)));
  for (const page of data.pages) {
    const label = pageLocator(opt.kind, page.number);
    if (needle) {
      const hits = searchLines(page.text, needle);
      if (!hits.length) continue;
      blocks.push(label + '（' + page.method + '）\n' + hits.join('\n'));
    } else {
      const content = page.text.trim() || (opt.kind === 'pptx' ? '本张幻灯片没有可提取的正文或表格。' : '本页没有识别到文字。');
      blocks.push(label + '（' + page.method + '）\n' + content + (page.notice ? '\n' + page.notice : ''));
    }
    locations.push(label);
  }
  const end = opt.offset + data.pages.length;
  if (end <= opt.offset) throw Error('本机媒体读取器没有返回指定页面。');
  const range = pageLocator(opt.kind, opt.offset + 1) + (end > opt.offset + 1 ? ' 至 ' + pageLocator(opt.kind, end) : '');
  return {
    text:blocks.join('\n\n') || range + ' 未找到“' + query.query + '”。',
    location:display + ' · ' + (locations.join('、') || range), totalPages:count, offset:opt.offset,
    nextOffset:end < Math.min(count, opt.last ?? Infinity) ? end : null,
    ...(data.dimensions ? {dimensions:data.dimensions} : {}),
    ...(data.imageDataUrl ? {imageDataUrl:data.imageDataUrl, imageLocation:pageLocator(opt.kind, opt.offset + 1)} : {}),
  };
}
module.exports = { readMedia };
