'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const validId = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value);
const validName = value => typeof value === 'string' && !!value && Buffer.byteLength(value) <= 255 &&
  !/[<>:"/\\|?*\u0000-\u001f\u007f]/u.test(value) && !/[. ]$/u.test(value) && !/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(value);
const validInputName = part => process.platform === 'win32' ? validName(part) :
  typeof part === 'string' && part.length > 0 && part!=='.' && part!=='..' && !/[\\/\x00]/.test(part) && Buffer.byteLength(part)<=255;
const nameKey = value => value.normalize('NFC').toLowerCase();

function registerFile(session, relative) {
  const parts = typeof relative === 'string' ? relative.split('/') : [];
  if (!parts.length || !parts.every(validInputName)) throw new Error('输入文件路径无效。');
  let prefix = '';
  for (const part of parts) {
    prefix = prefix ? prefix + '/' + part : part;
    const key = nameKey(prefix);
    const former = session.paths.get(key);
    if (former && (former !== prefix || prefix === relative || session.files.has(key))) {
      throw new Error('工作目录内文件重名：' + prefix);
    }
    session.paths.set(key, prefix);
  }
  session.files.add(nameKey(relative));
}

function createInputSessions(rootPromise) {
  const pending = new Map();
  let generation = 0;
  async function beginInputs(conversationId) {
    if (!validId(conversationId)) throw new Error('对话 ID 无效。');
    const started = generation;
    const root = await rootPromise;
    const id = randomUUID();
    const work = path.join(root, '.inputs-' + id);
    await fs.mkdir(work, { mode: 0o700 });
    if (started !== generation) {
      await fs.rm(work, { recursive: true, force: true });
      throw new Error('数据准备已取消。');
    }
    pending.set(id, { work, conversationId, paths: new Map(), files: new Set(), current: null, operation: null });
    return id;
  }

  function sessionFor(id, conversationId) {
    const session = pending.get(id);
    if (!session || session.conversationId !== conversationId) throw new Error('找不到本对话的数据准备记录。');
    return session;
  }

  async function appendInput(id, conversationId, part) {
    const session = sessionFor(id, conversationId);
    if (session.operation) throw new Error('上一个数据块仍在写入。');
    session.operation = append(session, part);
    try { await session.operation; }
    catch (error) {
      // A partial write (for example on a full disk) must never reach a script.
      pending.delete(id);
      await fs.rm(session.work, { recursive: true, force: true });
      throw error;
    } finally { session.operation = null; }
  }

  async function append(session, part) {
    const { path: relative, size, offset, bytes } = part || {};
    if (!(bytes instanceof Uint8Array) || bytes.byteLength > 1024 * 1024 ||
        !Number.isSafeInteger(size) || !Number.isSafeInteger(offset) || offset < 0 ||
        size < offset + bytes.byteLength || (!bytes.length && size !== 0)) throw new Error('输入数据块无效。');
    if (!session.current) {
      if (offset !== 0) throw new Error('输入数据起始位置无效。');
      registerFile(session, relative);
      session.current = { relative, size, offset: 0 };
      await fs.mkdir(path.join(session.work, path.dirname(relative)), { recursive: true, mode: 0o700 });
    }
    const current = session.current;
    if (relative !== current.relative || size !== current.size || offset !== current.offset) throw new Error('输入数据块顺序有误。');
    await fs.writeFile(path.join(session.work, relative), bytes, { flag: offset ? 'a' : 'wx', mode: 0o600 });
    current.offset += bytes.length;
    if (current.offset === size) session.current = null;
  }

  function takeInputs(id, conversationId) {
    const session = sessionFor(id, conversationId);
    if (session.operation || session.current) throw new Error('输入数据尚未写完。');
    pending.delete(id);
    return session;
  }

  async function discardInputs(id, conversationId) {
    if (!pending.has(id)) return;
    const session = sessionFor(id, conversationId);
    pending.delete(id);
    await session.operation?.catch(() => {});
    await fs.rm(session.work, { recursive: true, force: true });
  }

  async function discardAll() {
    generation++;
    await Promise.all([...pending].map(([id, session]) => discardInputs(id, session.conversationId)));
  }
  async function copyCachedInput(id, chat, relative, source) {
    const session = sessionFor(id, chat);
    if (session.operation || session.current) throw Error('输入文件仍在准备。');
    registerFile(session, relative);
    const dest = path.join(session.work, relative);
    session.operation = (async () => {
      await fs.mkdir(path.dirname(dest), {recursive:true, mode:0o700});
      // A clone-on-write copy isolates script edits from the persistent reader cache.
      const {COPYFILE_EXCL, COPYFILE_FICLONE} = require('node:fs').constants;
      await fs.copyFile(source, dest, COPYFILE_EXCL | COPYFILE_FICLONE);
    })();
    try { await session.operation; }
    catch (e) { pending.delete(id); await fs.rm(session.work,{recursive:true,force:true}); throw e; }
    finally { session.operation=null; }
  }
  return { beginInputs, appendInput, copyCachedInput, takeInputs, discardInputs, discardAll };
}

// Data already lives in the library. Keep scripts, artifacts and logs in history,
// and release the working copies after execution or the next app start.
async function releaseCopies(base) {
  const manifest = path.join(base, 'input-files.json');
  let names;
  try { names = JSON.parse(await fs.readFile(manifest, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  const work = path.join(base, 'work');
  for (const name of names) {
    if (typeof name !== 'string' || !name.split('/').every(validInputName)) throw new Error('输入文件路径无效。');
    const filename = path.join(work, name);
    try {
      if (await fs.realpath(path.dirname(filename)) === path.dirname(filename)) await fs.unlink(filename);
    } catch (error) {
      if (!['ENOENT','ENOTDIR','EISDIR'].includes(error.code)) throw error;
    }
  }
  await fs.unlink(manifest);
}

module.exports = { validId, validName, nameKey, createInputSessions, releaseCopies };
