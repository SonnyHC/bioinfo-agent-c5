'use strict';

const { access, readdir, stat } = require('node:fs/promises');
const { constants } = require('node:fs');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const os = require('node:os');
const path = require('node:path');
const execute = promisify(execFile);
const windows = process.platform === 'win32';

function pathDirs() {
  return (process.env.PATH || '').split(path.delimiter).filter(dir => path.isAbsolute(dir) && !/[/\\]Microsoft[/\\]WindowsApps[/\\]?$/i.test(dir));
}

async function firstExecutable(candidates) {
  for (const file of candidates) {
    if (!file || !path.isAbsolute(file)) continue;
    try {
      if (!(await stat(file)).isFile()) continue;
      await access(file, windows ? constants.F_OK : constants.X_OK);
      return file;
    } catch { /* Try the next installation. */ }
  }
}

async function versionedDirs(root, prefix) {
  try {
    return (await readdir(root, { withFileTypes: true })).filter(item => item.isDirectory() && item.name.startsWith(prefix))
      .map(item => item.name).sort((a,b) => b.localeCompare(a, undefined, { numeric: true })).map(name => path.join(root, name));
  } catch { return []; }
}

async function discoverEnvironments() {
  const home = os.homedir();
  const local = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const managed = windows ? path.join(local, 'BioInfoBuddy') : path.join(home, '.local', 'share', 'bioinfobuddy');
  const programs = process.env.ProgramFiles || 'C:\\Program Files';
  const condaRoots = [path.join(managed, 'miniconda3'), ...[home, ...(windows ? [local, process.env.ProgramData].filter(Boolean) : ['/opt'])].flatMap(root =>
    ['miniconda3','miniforge3','anaconda3'].map(folder => path.join(root, folder))), '/opt/homebrew/Caskroom/miniforge/base'];
  const conda = await firstExecutable([process.env.CONDA_EXE, ...pathDirs().map(dir => path.join(dir, windows ? 'conda.exe' : 'conda')),
    ...condaRoots.map(root => path.join(root, windows ? 'Scripts/conda.exe' : 'bin/conda'))]);
  const found = [];
  for (const [language, name] of [['r',windows ? 'sc_r_win' : 'sc_r_mac'],['python','st'],['python','bioinfobuddy-st']]) {
    const prefix = path.join(managed, 'environments', name);
    const locations = language === 'r' ? (windows ? ['Scripts/Rscript.exe','Lib/R/bin/Rscript.exe','Lib/R/bin/x64/Rscript.exe','Library/bin/Rscript.exe','bin/Rscript.exe','Rscript.exe'] : ['bin/Rscript']) : [windows ? 'python.exe' : 'bin/python'];
    const executable = await firstExecutable(locations.map(file => path.join(prefix, file)));
    if (executable) found.push({ id: 'conda-' + name, language, label: 'Conda · ' + name, executable, prefix, conda });
  }
  const rDirs = windows ? (await versionedDirs(path.join(programs,'R'),'R-')).flatMap(dir => [path.join(dir,'bin'),path.join(dir,'bin','x64')])
    : ['/opt/homebrew/bin','/usr/local/bin','/Library/Frameworks/R.framework/Resources/bin'];
  const pythonDirs = windows ? [...await versionedDirs(path.join(local,'Programs','Python'),'Python'),
    ...await versionedDirs(path.join(local,'Python'),'pythoncore-'), ...await versionedDirs(programs,'Python')]
    : ['/opt/homebrew/bin','/usr/local/bin','/Library/Frameworks/Python.framework/Versions/Current/bin','/usr/bin'];
  for (const [language, label, dirs, bin] of [
    ['r','R',rDirs,windows ? 'Rscript.exe' : 'Rscript'],
    ['python','Python',pythonDirs,windows ? 'python.exe' : 'python3'],
  ]) {
    const candidates = [...new Set([...pathDirs(), ...dirs].map(dir => path.join(dir, bin)))];
    // The Apple developer tools stub can open an interactive install prompt on fresh Macs.
    if (process.platform === 'darwin' && candidates.includes('/usr/bin/python3')) {
      try { await execute('/usr/bin/xcode-select', ['-p'], {timeout:2000}); }
      catch { candidates.splice(candidates.indexOf('/usr/bin/python3'),1); }
    }
    const executable = await firstExecutable(candidates);
    if (executable) found.push({id: 'system-' + language, language, label: '系统 ' + label + ' · ' + executable, executable});
  }
  return found;
}

async function interpreterEnvironment(runtime) {
  let env = {...process.env};
  if (runtime.prefix) {
    for (const key of ['PYTHONHOME','PYTHONPATH','R_HOME','R_LIBS','R_LIBS_USER','R_LIBS_SITE']) delete env[key];
    if (runtime.conda) {
      // Capture the activated environment first. User filenames are passed directly to the
      // interpreter, never interpolated into the platform-specific shell used by conda run.
      const command = windows ? [path.join(process.env.SystemRoot || 'C:\\Windows','System32','cmd.exe'), '/d','/u','/c','set'] : ['/usr/bin/env','-0'];
      const result = await execute(runtime.conda, ['run','--prefix',runtime.prefix,'--no-capture-output',...command], {
        cwd: os.tmpdir(), env, encoding:'buffer', windowsHide:true, maxBuffer:4*1024*1024, timeout:30000,
      }).catch(error => { throw new Error('Conda 环境启动失败：' + (String(error.stderr || error.message).trim())); });
      const raw = result.stdout.toString(windows ? 'utf16le' : 'utf8');
      const activated = {};
      for (const entry of raw.split(windows ? /\r?\n/ : '\0')) {
        const equals = entry.indexOf('=');
        if (equals > 0) activated[entry.slice(0,equals)] = entry.slice(equals+1);
      }
      if (!Object.keys(activated).some(key => key.toUpperCase() === 'PATH')) throw new Error('Conda 未返回所选环境的 PATH。');
      env = activated;
    } else {
      const dirs = windows ? ['', 'Library/mingw-w64/bin','Library/usr/bin','Library/bin','Scripts','bin'] : ['bin'];
      const key = Object.keys(env).find(item => item.toUpperCase() === 'PATH') || 'PATH';
      env[key] = [...dirs.map(dir => path.join(runtime.prefix,dir)),env[key]].filter(Boolean).join(path.delimiter);
    }
    env.CONDA_PREFIX = runtime.prefix;
    if (runtime.language === 'r') env.R_LIBS_USER = path.join(runtime.prefix,'lib','R','library');
  }
  env.PYTHONUTF8 = '1';
  env.PYTHONDONTWRITEBYTECODE = '1';
  return env;
}

module.exports = { discoverEnvironments, interpreterEnvironment };
