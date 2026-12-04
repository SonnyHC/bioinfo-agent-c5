'use strict';

const { createHash } = require('node:crypto');
const { extname } = require('node:path');
const { inspectTable } = require('./table-profile.mjs');
const { version } = require('../package.json');

const MAX_FILE = 2 * 1024 * 1024;
function fail(message) { throw new Error(message); }

function inspectRequest(body) {
  try {
    if (!body || typeof body !== 'object' || Array.isArray(body)) fail('请求必须是 JSON 对象。');
    if (body.action === 'status') return { status: 200, data: { version, mode: 'desktop', maxUploadMB: 2, pythonReady: false } };
    if (body.action !== 'inspect') fail('未知的分析操作。');
    if (typeof body.name !== 'string' || Array.from(body.name).length > 250) fail('文件名无效。');
    const suffix = extname(body.name).toLowerCase();
    if (!['.csv', '.tsv', '.xlsx'].includes(suffix)) fail('请选择 CSV、TSV 或 XLSX 文件。');
    const encoded = body.file;
    if (typeof encoded !== 'string') fail('文件编码无效。');
    if (encoded.length > Math.ceil(MAX_FILE / 3) * 4) fail('文件超过 2 MB，请选择需要分析的表格。');
    if (encoded.length % 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded) || /\s/.test(encoded)) fail('文件编码无效。');
    const raw = Buffer.from(encoded, 'base64');
    if (!raw.length || raw.length > MAX_FILE) fail('请选择非空且不超过 2 MB 的文件。');
    const data = inspectTable(raw, suffix, createHash('sha256').update(raw).digest('hex'));
    return { status: 200, data };
  } catch (error) {
    return { status: 422, data: { error: error.message } };
  }
}

module.exports = { inspectRequest };
