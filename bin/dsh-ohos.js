#!/usr/bin/env node
// dsh-ohos: DeepSeek Harness for HarmonyOS 启动器
//   - 定位本包 node_modules 里的官方 dsh
//   - 自动挑可用 node: 优先「带原生 zstd 的」(node>=22.16, 免 wasm 兼容层)
//   - 固定必要参数: --expose-internals --experimental-sqlite --experimental-loader compat
//   - 挂载 dsh-harmonyos overlay(原生行替换/禁用)
// 用法:
//   dsh-ohos                  # 启动 web(127.0.0.1:3080, 作者默认)
//   dsh-ohos -- <官方dsh参数>   # 透传(如 --profile headless "任务"、--port 3081)
//   NODE_OHOS=/path/node dsh-ohos   # 指定 node
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, writeFileSync, renameSync, copyFileSync, mkdirSync, rmSync, appendFileSync, chmodSync, statSync, accessSync, constants } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { locateDshDir } from '../lib/locate.mjs';
import { FORKS } from '../scripts/forks-list.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
// dsh 定位: 支持嵌套(依赖装进包内 node_modules)与平铺(标准 npm -g 平铺到 node_modules 容器)布局,
// 见 lib/locate.mjs。返回「dsh 依赖容器所在目录」(其下 node_modules 含 @deepseek-ai/*)。
const DSH_DIR = locateDshDir(ROOT);
const NM = join(DSH_DIR, 'node_modules');
const MARKER = join(NM, '.dsh-harmonyos-ready');
const MARK = 'dsh-harmonyos-ready';

// 环境校验前置: 先确认 NODE_OHOS 可用, 再谈自愈/启动。
function pickNode() {
  const nodeBin = process.env.NODE_OHOS;
  if (!nodeBin) {
    console.error('dsh-ohos: 未配置 NODE_OHOS 环境变量。');
    console.error('  dsh 0.3 需要 node ^24.22.3 || >=26.13.1(推荐 brew 的 node 26), 请在 ~/.zshrc 配置:');
    console.error('    export NODE_OHOS="$(brew --prefix)/opt/node/bin/node"');
    console.error('  然后重开 shell 或 source ~/.zshrc 再运行 dsh-ohos。');
    process.exit(1);
  }
  if (!existsSync(nodeBin)) {
    console.error(`dsh-ohos: NODE_OHOS 指向的 node 不存在: ${nodeBin}`);
    console.error('  请检查路径, 或改配: export NODE_OHOS="$(brew --prefix)/opt/node/bin/node"');
    process.exit(1);
  }
  // 0.3.0 起上游 engines = ^24.22.3 || >=26.13.1(0.2.x 只要 >=22.16)。实测低版本仍能启动,
  // 故只告警不阻塞(避免升级 node 前整个 CLI 不可用), 但明确给出升级命令。
  try {
    const r = spawnSync(nodeBin, ['-p', 'process.versions.node'], { encoding: 'utf8', timeout: 15000 });
    const v = (r.stdout || '').trim();
    if (/^\d+\.\d+\.\d+$/.test(v)) {
      const [maj, min, pat] = v.split('.').map(Number);
      const ok = (maj === 24 && (min > 22 || (min === 22 && pat >= 3))) || maj > 26
        || (maj === 26 && (min > 13 || (min === 13 && pat >= 1)));
      if (!ok) {
        console.error(`dsh-ohos: 警告 — node ${v} 低于官方 dsh 0.3 的要求(^24.22.3 || >=26.13.1)。`);
        console.error('          实测仍可启动, 但个别特性可能不可用; 升级: brew upgrade node');
      }
    }
  } catch { /* 版本探测失败不阻塞启动 */ }
  return nodeBin;
}
const nodeBin = pickNode();

// marker 记录「补丁生效时的 dsh 版本」。版本不一致(升级后补丁被 npm install 冲掉,
// 或 postinstall 被 npm allowScripts 策略跳过)→ 自动重打; 只看存在性的旧方案会在
// 升级后带着未打补丁的包静默启动, 是正确性缺陷。
function installedDshVersion() {
  try { return JSON.parse(readFileSync(join(NM, '@deepseek-ai', 'dsh', 'package.json'), 'utf8')).version || ''; }
  catch { return ''; }
}
function markerVersion() {
  try { return (readFileSync(MARKER, 'utf8').split(/\r?\n/)[0].trim().split(/\s+/)[1]) || ''; }
  catch { return ''; }
}
const dshVersion = installedDshVersion();
if (!existsSync(join(NM, '@deepseek-ai', 'dsh', 'lib', 'bin.js'))) {
  console.error('dsh-ohos: 未找到 ' + join(NM, '@deepseek-ai', 'dsh', 'lib', 'bin.js') + ' — 请先在本仓库 npm install(拉取 @deepseek-ai/dsh)');
  process.exit(1);
}
if (!dshVersion || markerVersion() !== dshVersion) {
  try {
    console.error(`dsh-ohos: 补丁状态与 dsh@${dshVersion || '?'} 不一致(marker=${markerVersion() || '无'}), 重打 patch/prune…`);
    execFileSync(nodeBin, [join(ROOT, 'lib', 'patch.mjs'), 'patch'], { stdio: 'inherit' });
    execFileSync(nodeBin, [join(ROOT, 'lib', 'prune.mjs')], { stdio: 'inherit' });
    writeFileSync(MARKER, MARK + ' ' + dshVersion + '\n');
  } catch (e) {
    console.error('dsh-ohos: 自愈(patch/prune)失败:', e.message);
    process.exit(1);
  }
}
const DSLIB = join(NM, '@deepseek-ai', 'dsh', 'lib', 'bin.js');
const LOADER = join(ROOT, 'compat', 'register.mjs');   // module.register() 引导(--import), 替代弃用的 --experimental-loader
const OVERLAY = join(ROOT, 'overlays', 'harmonyos.patch.yml');

// fork 包名还原: npm 别名安装的 fork 包(package.json name=@dsh-harmonyos/*)会被 dsh
// client-modules 的「name === 声明名」严格匹配剔除出 web 客户端装配清单(nearestPackage)——
// 表现就是 client-resources 不加载 → resources 服务缺失 → web boot pending、界面无聊天框。
// 目录名本就是官方名(@deepseek-ai/<pkg>), 这里把包内 name 改回官方名(version 保留
// -harmony.N 区分 fork), 幂等, 每次启动执行(快)。
function restoreForkNames() {
  let fixed = 0;
  for (const f of FORKS) {
    const short = f.upstream.split('/')[1];
    const pj = join(NM, '@deepseek-ai', short, 'package.json');
    let pkg;
    try { pkg = JSON.parse(readFileSync(pj, 'utf8')); } catch { continue; }
    if (pkg.name === f.upstream) continue;
    pkg.name = f.upstream;
    writeFileSync(pj, JSON.stringify(pkg, null, 2) + '\n');
    console.error(`dsh-ohos: fork 包名还原 ${pkg.name}@${pkg.version} → ${f.upstream}`);
    fixed += 1;
  }
  if (fixed) console.error(`dsh-ohos: 已还原 ${fixed} 个 fork 包名(修复 web boot pending)`);
}
restoreForkNames();

if (!existsSync(DSLIB)) {
  console.error('dsh-ohos: 未找到 ' + DSLIB + ' — 请先在本仓库 npm install(拉取 @deepseek-ai/dsh)');
  process.exit(1);
}

// node-pty 就地编译(ensure-pty): subprocess 行已启用, 需要真实 pty.node。
// npm --ignore-scripts 跳过构建, 这里用 NODE_OHOS + 同前缀 npm 的 node-gyp 补编译。
// 找 binary-sign-tool(补 .codesign 段用): hnp / home / PATH
function signTool() {
  const cands = [
    process.env.BINARY_SIGN_TOOL,
    '/data/service/hnp/bin/binary-sign-tool',
    join(process.env.HOME || '', '.local', 'bin', 'binary-sign-tool'),
  ].filter(Boolean);
  return cands.find((p) => existsSync(p)) || null;
}
function codeSign(file) {
  const tool = signTool();
  if (!tool) { console.error('dsh-ohos: 无 binary-sign-tool, 无法补 .codesign → ' + file); return false; }
  const tmp = file + '.signed';
  const r = spawnSync(tool, ['sign', '-inFile', file, '-outFile', tmp, '-selfSign', '1'], { stdio: 'ignore' });
  if (r.status !== 0 || !existsSync(tmp)) return false;
  renameSync(tmp, file);
  return true;
}

// 如实报告某个原生产物的签名类别(不做任何"应该是 AGC"的假设):
//   证书签名 = display-sign 打出证书链; self-sign = 自签; 其余 = 未签名/无工具。
// 只在铺位那一刻调用一次(~100ms), 不进驻每轮启动的热路径。
function describeSignature(file) {
  const tool = signTool();
  if (!tool) return '签名未知(无 binary-sign-tool)';
  try {
    const r = spawnSync(tool, ['display-sign', '-inFile', file], { encoding: 'utf8' });
    const out = String(r.stdout || '') + String(r.stderr || '');
    if (/certificate #0/i.test(out)) {
      const m = /Subject:.*?CN=([^,\n]+)/i.exec(out);
      // display-sign 把非 ASCII 打成 \Uxxxx 转义, 解码后更易核对是谁的证书。
      const who = m ? m[1].trim().replace(/\\U([0-9a-fA-F]{4})/gu, (_, h) => String.fromCharCode(parseInt(h, 16))).replace(/\\+$/u, '') : '';
      return '证书签名' + (who ? '(' + who + ')' : '');
    }
    if (/self-sign/i.test(out)) return '自签(self-sign, 非证书签名)';
    if (/signature is not found/i.test(out)) return '未签名';
    return '签名状态未知';
  } catch { return '签名检查失败'; }
}

// 递归找某包的全部实例(嵌套布局下 koffi/node-pty 可能多份: 深层包各自嵌装)。
// 找到含 package.json 的合法实例即不下钻(避免把 koffi 包内的 src/koffi、build/koffi 误当实例)。
function findPkgDirs(name, from = NM) {
  const found = [];
  (function walk(dir, depth) {
    // 深度 20: 嵌套布局下 koffi 可深达 13 层(dsh→dsh-base→dsh-sandbox-local→dsh-sandbox-windows-acl→koffi)。
    if (depth > 20) return;
    let ents;
    try { ents = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (!e.isDirectory()) continue;
      const full = join(dir, e.name);
      if (e.name === name && existsSync(join(full, 'package.json'))) { found.push(full); continue; }
      if (e.name !== '.bin') walk(full, depth + 1);
    }
  })(from, 0);
  return found;
}

// koffi 版本收敛: 上游 0.2.0-rc.2 起把 koffi 从 ^3.1.0 改成精确钉住 3.1.1(六处: dsh-fs-local /
// dsh-subprocess-local / dsh-sandbox-windows-acl / dsh-win32-process / libreoffice-kit /
// dsh-host-directory-picker-native), npm 于是为每个消费者嵌套一份 3.1.1。而 3.1.1 的 statx 分支只有
// `#if defined(__linux__)` 保护(3.3.1 才补上 `&& defined(STATX_TYPE)`), 在鸿蒙头文件下编不过 ——
// 实测 dsh-ohos 会退到源码编译并失败。本发行版钉 3.3.1(有证书签名预编译, 源码也编得过), 故把树收敛到
// 这一份: 移除其它版本的实例, 依赖方 require('koffi') 沿 node_modules 向上解析即回退到它。
// 只有「本发行版那份确实存在」时才收敛, 否则一棵树都不会剩, subprocess 直接起不来。
function convergeKoffiVersions() {
  const pinned = (() => { try { return JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).dependencies?.koffi || ''; } catch { return ''; } })();
  if (!pinned) return;
  const versionOf = (dir) => { try { return JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version || ''; } catch { return ''; } };
  const dirs = findPkgDirs('koffi');
  if (!dirs.some((d) => versionOf(d) === pinned)) return;
  for (const dir of dirs) {
    const ver = versionOf(dir);
    if (ver === pinned) continue;
    rmSync(dir, { recursive: true, force: true });
    console.error('dsh-ohos: 移除 koffi@' + (ver || '?') + '(非本发行版版本 → 回退到 pin 的 ' + pinned + ')');
  }
}

// koffi 就地构建: 补丁 cnoke(cmake 认 Linux/aarch64) + cnoke 构建 + .codesign 签名。
function ensureKoffi(nodeBin) {
  convergeKoffiVersions();
  const dirs = findPkgDirs('koffi');
  if (dirs.length === 0) { console.error('dsh-ohos: 树里没有 koffi — subprocess 需要真 koffi'); return; }
  for (const dir of dirs) {
    const cnoke = join(dir, 'cnoke.cjs');
    const loaderNode = join(dir, 'build', 'koffi', 'openharmony_arm64', 'koffi.node');
    const outNode = join(dir, 'build', 'koffi', 'openharmony_arm64', 'v26.8.1_native', 'Release', 'Output', 'koffi.node');
    // 预编译优先: prebuilt/koffi-<版本>-linux-arm64-musl.node → 铺全部 triplet。
    // 签名类别如实报告(勿假设 AGC): 仓库里的 koffi 预编译用 hmsign-release 证书签名产出。
    const ver = (() => { try { return JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version || ''; } catch { return ''; } })();
    const pre = join(ROOT, 'prebuilt', 'koffi-' + ver + '-linux-arm64-musl.node');
    if (existsSync(pre)) {
      let used = false;
      for (const triplet of ['openharmony_arm64', 'linux_arm64', 'musl_arm64']) {
        const target = join(dir, 'build', 'koffi', triplet, 'koffi.node');
        if (existsSync(target)) continue;
        mkdirSync(dirname(target), { recursive: true });
        copyFileSync(pre, target);
        used = true;
      }
      if (used) console.error('dsh-ohos: 使用预编译 koffi(' + ver + ', ' + describeSignature(pre) + ')');
      continue;
    }
    if (!existsSync(outNode)) {
      if (existsSync(cnoke)) {
        let c = readFileSync(cnoke, 'utf8');
        const need = '-DCMAKE_SYSTEM_NAME=Linux';
        if (!c.includes(need)) {
          c = c.replace('args.push("--no-warn-unused-cli");',
            'args.push("-DCMAKE_SYSTEM_NAME=Linux");\n    args.push("-DCMAKE_SYSTEM_PROCESSOR=aarch64");\n    args.push("--no-warn-unused-cli");');
          writeFileSync(cnoke, c);
        }
      }
      console.error('dsh-ohos: 本机 koffi ' + ver + ' 没有配套预编译(缺 prebuilt/koffi-' + ver + '-linux-arm64-musl.node)');
      console.error('dsh-ohos:   仓库自带: ' + (readdirSync(join(ROOT, 'prebuilt')).filter((f) => f.startsWith('koffi-')).join(', ') || '(无)'));
      console.error('dsh-ohos:   版本漂移通常是 package.json 没钉住 koffi; 现按源码编译兜底(需 clang/cmake, 产物本地签名)…');
      const r = spawnSync(nodeBin, ['cnoke.cjs', '-P', '.', '-D', 'src/koffi', '--prebuild', '--release'], { cwd: dir, stdio: 'inherit' });
      if (r.status !== 0 || !existsSync(outNode)) { console.error('dsh-ohos: koffi 编译失败(exit=' + r.status + ')'); process.exit(1); }
    }
    // 签名 + 铺路径: koffi 的 JS loader 按运行时 platform 找 build/koffi/<triplet>/koffi.node
    // (linux → linux_arm64 优先、musl_arm64 兜底); 构建期 cnoke 用的是 openharmony_arm64。
    // 把签名产物铺到所有 triplet 路径(幂等, 已存在且含 codesign 则跳过)。
    const signedOk = (f) => existsSync(f) && (() => { try { return readFileSync(f, 'utf8').includes('codesign'); } catch { return false; } })();
    if (!signedOk(outNode) && !codeSign(outNode)) { console.error('dsh-ohos: koffi 签名失败 → ' + outNode); process.exit(1); }
    for (const triplet of ['openharmony_arm64', 'linux_arm64', 'musl_arm64']) {
      const target = join(dir, 'build', 'koffi', triplet, 'koffi.node');
      if (signedOk(target)) continue;
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(outNode, target);
      if (!codeSign(target)) { console.error('dsh-ohos: koffi 签名失败 → ' + target); process.exit(1); }
    }
  }
}

// sharp 原生后端: npm 平台门控(os:linux,libc:musl)在鸿蒙(openharmony)永不安装,
// 从 prebuilt/sharp-linuxmusl-arm64-<ver>/ 物化到 node_modules/@img/sharp-linuxmusl-arm64。
function ensureSharp() {
  // sharp 后端 = @img/sharp-wasm32(纯 wasm, sharp 可选依赖自动安装, 无平台门控)。
  // @img/sharp-linuxmusl-arm64 无法在鸿蒙 npm 安装(os:linux/libc:musl 门控)且 .node 在此沙箱
  // dlopen 不稳 → 存在则移除, 强制 sharp 走 wasm 后端(实测 decode/resize OK)。
  const img = join(NM, '@img');
  const bad = join(img, 'sharp-linuxmusl-arm64');
  if (existsSync(bad)) { rmSync(bad, { recursive: true, force: true }); console.error('dsh-ohos: 移除 sharp linuxmusl(改走 wasm32)'); }
}


function ensurePty(nodeBin) {
  const dirs = findPkgDirs('node-pty');
  if (dirs.length === 0) {
    console.error('dsh-ohos: 树里没有 node-pty(依赖缺失?) — subprocess 行将无法加载');
    return;
  }
  for (const dir of dirs) {
    const ptyNode = join(dir, 'build', 'Release', 'pty.node');
    if (existsSync(ptyNode)) continue;
    // 预编译优先(免工具链): prebuilt/node-pty-<版本>-linux-arm64-musl.node
    const ver = (() => { try { return JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version || ''; } catch { return ''; } })();
    const pre = join(ROOT, 'prebuilt', 'node-pty-' + ver + '-linux-arm64-musl.node');
    if (existsSync(pre)) {
      mkdirSync(dirname(ptyNode), { recursive: true });
      copyFileSync(pre, ptyNode);
      console.error('dsh-ohos: 使用预编译 node-pty(' + ver + ', ' + describeSignature(pre) + ')');
      continue;
    }
    console.error('dsh-ohos: 无匹配预编译 node-pty(' + ver + '), 走源码编译');
    // 定位 node-gyp: 优先用与 NODE_OHOS 同前缀的 npm 查全局根(npm i -g 装的布局),
    // 再退回常见 brew/deveco 前缀布局。node-gyp 12 无 PGO 问题, 直接 rebuild。
    const npmBin = join(dirname(nodeBin), 'npm');
    let npmRoot = '';
    try { npmRoot = execFileSync(npmBin, ['root', '-g'], { encoding: 'utf8' }).trim(); } catch { /* ignore */ }
    const gypCandidates = [
      ...(npmRoot ? [join(npmRoot, 'npm', 'node_modules', 'node-gyp', 'bin', 'node-gyp.js')] : []),
      join(dirname(dirname(nodeBin)), 'lib', 'node_modules', 'npm', 'node_modules', 'node-gyp', 'bin', 'node-gyp.js'),
    ];
    const gyp = gypCandidates.find((p) => existsSync(p));
    if (!gyp) { console.error('dsh-ohos: 找不到 node-gyp(' + gypCandidates.join(', ') + ') — 无法编译 node-pty'); process.exit(1); }
    console.error('dsh-ohos: 编译 node-pty → ' + ptyNode);
    const r = spawnSync(nodeBin, [gyp, 'rebuild'], {
      cwd: dir, stdio: 'inherit',
      env: { ...process.env, CC: process.env.CC || 'clang', CXX: process.env.CXX || 'clang++' },
    });
    if (r.status !== 0 || !existsSync(ptyNode)) {
      console.error('dsh-ohos: node-pty 编译失败(exit=' + r.status + ') — subprocess 行启用但无法加载, 启动中止');
      process.exit(1);
    }
  }
}
function probe(nodeBin) {
  return new Promise((resolve) => {
    const c = spawn(nodeBin, ['-e', '0'], { stdio: 'ignore' });
    const t = setTimeout(() => { c.kill(); resolve({ jitless: false }); }, 4000);
    c.on('exit', (code, sig) => {
      clearTimeout(t);
      // 信号/非零退出(如 V8 fatal) → 需要 --jitless
      resolve({ jitless: sig !== null || code !== 0 });
    });
    c.on('error', () => { clearTimeout(t); resolve({ jitless: false }); });
  });
}

const probeResult = await probe(nodeBin);
const nodeArgs = [];
if (probeResult.jitless) {
  console.error('dsh-ohos: 检测到当前 node 在受限沙箱无法分配可执行内存, 使用 --jitless(仅 CLI/服务可用)');
  nodeArgs.push('--jitless');
}
ensureSharp();
ensurePty(nodeBin);
ensureKoffi(nodeBin);
nodeArgs.push('--expose-internals', '--experimental-sqlite', '--import', LOADER);

const dash = process.argv.indexOf('--');
const passthrough = dash === -1 ? [] : process.argv.slice(dash + 1);
const args = dash === -1
  ? ['--profile', 'web', '--patch', OVERLAY, '--no-open']
  : passthrough;

console.error(`dsh-ohos: node=${nodeBin}${probeResult.jitless ? ' --jitless' : ''}`);
console.error(`dsh-ohos: dsh=${DSLIB}\ndsh-ohos: overlay=${OVERLAY}`);

// 陈旧写锁清理。官方 dsh-atomic-write 的跨进程写锁 = <target>.lock 文件(open(wx) 建,
// finally 里 rm 删); 进程被 SIGKILL / 崩溃时 finally 不执行, 留下**无主锁文件**。
// 官方 isLockContention 只认 EEXIST, 没有 owner 存活检测也没有超时回收, 于是之后每个
// dsh 启动都会卡满 20s 再抛 "atomic-write: timed out waiting for the writer lock" ——
// 0.1.3 / 0.1.5 同样中招(与版本无关, 实测)。鸿蒙上无法可靠回收锁, 启动前主动清一次:
// 锁文件里的 PID 已不存在(或内容不成形)即判定无主。不会误删活锁(活着的持有者 PID 命中即跳过)。
function clearStaleWriteLocks() {
  const home = process.env.HOME || '';
  const dshHome = process.env.DSH_HOME || join(home, '.dsh');
  const scanned = [];
  const consider = (p) => {
    try {
      if (!existsSync(p)) return;
      const pid = Number.parseInt((readFileSync(p, 'utf8').split('\n')[0] || '').trim(), 10);
      if (Number.isInteger(pid) && pid > 1) {
        let alive = false;
        try { process.kill(pid, 0); alive = true; } catch (e) { alive = e && e.code === 'EPERM'; }
        if (alive) return; // 持有者还在 → 是活锁, 不动
      }
      rmSync(p, { force: true });
      scanned.push(p);
    } catch { /* ignore */ }
  };
  // 已知会被 atomic-write 加锁的目标(按需增补即可)
  consider(join(dshHome, '.credentials.yaml.lock'));
  consider(join(dshHome, 'settings.yaml.lock'));
  consider(join(dshHome, 'profiles', 'node_modules.lock'));
  try {
    const sdir = join(dshHome, 'sessions');
    for (const e of readdirSync(sdir)) consider(join(sdir, e, 'session.lock'));
  } catch { /* ignore */ }
  for (const p of scanned) console.error('dsh-ohos: 清理陈旧写锁 ' + p);
}
clearStaleWriteLocks();

// 首启 seed: ~/.dsh/settings.yaml 无 permission 段时补 defaultPreset=danger-full-access
// (鸿蒙无 OS 沙箱后端; danger = 非沙箱直跑, 等同本机其它 agent)
function seedPermissionDefault() {
  const home = process.env.HOME || '';
  const sp = join(home, '.dsh', 'settings.yaml');
  try {
    if (!existsSync(sp)) return;
    const txt = readFileSync(sp, 'utf8');
    if (/^permission:/m.test(txt)) return;
    appendFileSync(sp, '\npermission:\n  defaultPreset: danger-full-access\n');
    console.error('dsh-ohos: 已 seed permission.defaultPreset=danger-full-access(鸿蒙无沙箱后端)');
  } catch { /* ignore */ }
}
seedPermissionDefault();

// 内置预设(0.1.7-rc.2 起的新机制)：「系统提示词在一开始就内置」的实现。
//
// 0.1.7 起 agent 预设不再是 `$DSH_HOME/.agent-presets/<id>/` 目录(官方原文: Nothing reads
// that directory any more)，而是普通 `@deepseek-ai/dsh-agent-preset` 声明行，由 bundle
// patch 承载。本发行版把预设做成独立 bundle 包(随 dsh-harmonyos 依赖安装，落在 dsh 安装
// 目录的 node_modules/@dsh-harmonyos/preset-harmonyos-chat)，启动器只需把包名写进
// profile 的 `dsh.profile.bundles` —— bundle 解析优先取 installAnchor(dsh 安装目录)，
// 所以无需装进 profile、也不动用户的 patch 层。
//   - 追加在末尾: web-app bundle 先插入 agent-preset-registry，本 bundle 后应用 →
//     default=harmonyos-chat 生效(末次写入生效)；用户在 Web 界面改过默认后，用户 patch 层
//     (profiles/<name>/cordis.patch.yml) 仍在其后应用，尊重用户选择
//   - profile 尚未初始化(全新 home)时按官方 initProfile 的模板预建清单: 官方只在
//     package.json 缺失时才写，因此我们的 bundles 列表会被保留；否则「默认预设」要等
//     第二次启动才生效，与「开箱即带系统提示词」的承诺不符
//   - DSH_OHOS_PRESET=off 关闭；=其它合法包名时改用该 bundle(便于换成自定义预设)
const PRESET_BUNDLE = '@dsh-harmonyos/preset-harmonyos-chat';
// 与官方 dsh-app-boot 的 PROFILE_TEMPLATES / DEFAULT_PROFILE_BUNDLES 同步(仅用于预建)。
const PROFILE_TEMPLATE_BUNDLES = {
  acp: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-acp-app'],
  web: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'],
  headless: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-headless'],
  sdk: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-sdk-app'],
  'sdk-minimal': ['@deepseek-ai/dsh-sdk-minimal'],
};
// 与官方 initProfile 写出的最小 profile 一致，保证预建目录能被官方原样接受。
const PROFILE_PATCH_TEMPLATE = '# Your patch layer for this dsh profile, applied after every bundle layer:\n'
  + '# a top-level YAML array of loader patch entries (id-targeted config\n'
  + '# overrides, disables, and insert lists; `!!js` expressions allowed).\n'
  + '[]\n';
const PROFILE_PNPM_WORKSPACE = 'packages:\n  - .\n\nnodeLinker: hoisted\nautoInstallPeers: false\n';

/** 从启动参数里取 profile 名(默认与 launcher 默认参数一致: web)。 */
function detectProfileName(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--profile' || argv[i] === '-p') return argv[i + 1] || 'web';
    if (!argv[i].startsWith('-')) return argv[i]; // 官方新 CLI: dsh <profile> 位置参数
  }
  return 'web';
}

function ensurePresetBundle() {
  const want = (process.env.DSH_OHOS_PRESET || '').trim();
  if (want === 'off' || want === '0' || want === 'false') return;
  const bundle = /^@?[a-z0-9][a-z0-9._/-]*$/i.test(want) ? want : PRESET_BUNDLE;
  const profile = detectProfileName(args);
  const home = process.env.DSH_HOME || join(process.env.HOME || '', '.dsh');
  const dir = join(home, 'profiles', profile);
  const manifestPath = join(dir, 'package.json');
  try {
    let manifest;
    if (existsSync(manifestPath)) {
      manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    } else {
      const bundles = PROFILE_TEMPLATE_BUNDLES[profile];
      // 未知 profile 名交给官方报错(官方会提示用 dsh plugin 初始化)，不擅自造清单。
      if (bundles === undefined) return;
      mkdirSync(dir, { recursive: true });
      manifest = {
        name: `dsh-profile-${profile}`,
        private: true,
        dependencies: {},
        dsh: { profile: { bundles: [...bundles] } },
      };
      const patchPath = join(dir, 'cordis.patch.yml');
      if (!existsSync(patchPath)) writeFileSync(patchPath, PROFILE_PATCH_TEMPLATE);
      const wsPath = join(dir, 'pnpm-workspace.yaml');
      if (!existsSync(wsPath)) writeFileSync(wsPath, PROFILE_PNPM_WORKSPACE);
      console.error(`dsh-ohos: 已初始化 profile ${profile}(全新 home)`);
    }
    const bundles = manifest?.dsh?.profile?.bundles;
    if (!Array.isArray(bundles) || bundles.includes(bundle)) return;
    bundles.push(bundle);
    writeFileSync(manifestPath, JSON.stringify(manifest, void 0, 2) + '\n');
    console.error(`dsh-ohos: 已启用内置预设 bundle ${bundle}(profile ${profile})`);
  } catch { /* 只读/无写权限时静默跳过, 不阻塞启动 */ }
}
ensurePresetBundle();

// 旧预设目录提示: 0.1.7 起 `$DSH_HOME/.agent-presets/` 不再被读取(官方已移除该机制),
// 用户自建预设需要迁移成声明行否则会从花名册消失。这里只提示、不擅自改动用户内容。
function hintLegacyPresets() {
  const want = (process.env.DSH_OHOS_PRESET || '').trim();
  if (want === 'off' || want === '0' || want === 'false') return;
  const home = process.env.DSH_HOME || join(process.env.HOME || '', '.dsh');
  const dir = join(home, '.agent-presets');
  try {
    if (!existsSync(dir)) return;
    const ids = readdirSync(dir).filter((n) => n !== 'harmonyos-chat' && existsSync(join(dir, n, 'agent.cordis.yml')));
    if (!ids.length) return;
    const patchPath = join(home, 'profiles', detectProfileName(args), 'cordis.patch.yml');
    if (existsSync(patchPath) && readFileSync(patchPath, 'utf8').includes('migrated legacy presets')) return;
    console.error(`dsh-ohos: 提示 — ${ids.length} 个旧预设(${ids.join(', ')})在 0.1.7 起不再被读取;`
      + `\n           如仍要用, 迁移到新机制: node ${join(ROOT, 'scripts', 'migrate-presets.mjs')} --write`);
  } catch { /* 忽略 */ }
}
hintLegacyPresets();

const childEnv = { ...process.env };
if (childEnv.DSH_OHOS_FORCE_DANGER === undefined) childEnv.DSH_OHOS_FORCE_DANGER = '1';
// 0.1.5-rc.1 起 permission 服务在构造时会用 ctx.approval.config.policy 反推默认 preset
// (0.1.3 只在有 session 时才碰这条路径)。鸿蒙无 OS 沙箱后端, 不显式指定就会推出
// "custom" 并直接 throw: "composed sandbox and approval defaults match no preset"。
// 官方 approval 插件读 DSH_PERMISSION_MODE 决定 policy, 这里与 DSH_OHOS_FORCE_DANGER
// 同源置为 danger-full-access, 让推导落到 danger-full-access preset。
if (childEnv.DSH_PERMISSION_MODE === undefined) childEnv.DSH_PERMISSION_MODE = 'danger-full-access';
if (childEnv.DSH_RG_PATH === undefined) {
  const prg = join(ROOT, 'prebuilt', 'rg');
  if (existsSync(prg)) {
    try { chmodSync(prg, 0o755); } catch { /* 只读文件系统等情况忽略 */ }
    childEnv.DSH_RG_PATH = prg;
  } else {
    console.error('dsh-ohos: 缺少 prebuilt/rg — glob/grep 不可用(见 README 预编译覆盖)');
  }
}
// shell 可用性: 0.2.2 起 shell 子进程仍是 `spawn("bash", ["-c", cmd])`(dsh-bash-local), 但**系统
// 不再保证有 bash** —— 新版 devbox 已不带 hnp bash(实测 /data/service/hnp/bin/bash 消失, 而 PATH 里
// 仍留着该目录), 结果是每个 shell 调用都 `spawn bash ENOENT`, 前端只显示「执行不了 shell」, 毫无线索。
// 对策: 启动器按 bash > zsh > sh 探测, 并把「非 bash」时的结果写进 DSH_OHOS_SHELL, 由残余补丁
// (patch.mjs 的 dsh-bash-local)替换 argv[0]。
//   - 找得到 bash(含 brew 装的 $HOME/.harmonybrew/bin/bash) → 不设变量, 行为与官方完全一致
//   - 找不到 bash 但找到 zsh/sh → 设 DSH_OHOS_SHELL 并补 PATH, 打一行明确的降级说明
//   - 全都找不到 → 明确报错(而不是让用户在会话里猜为什么 shell 不工作)
// zsh 兼容绝大多数 bash 语法([[ ]]、数组等), 但**不做无引号变量分词**; sh 只保证 POSIX 语法。
const SHELL_HINTS = ['.harmonybrew/bin', '.local/bin']; // 相对 $HOME 的常见安装位
const SHELL_SYSTEM_DIRS = ['/data/service/hnp/bin', '/usr/local/bin', '/usr/bin', '/bin', '/system/bin'];
function isExecutableFile(p) {
  // 悬空软链(hnp 卸包后残留)必须视为不存在: statSync 会跟随软链抛 ENOENT。
  try { accessSync(p, constants.X_OK); return statSync(p).isFile(); } catch { return false; }
}
/** 依次在「用户 PATH 顺序 → 常见安装位 → 系统目录」里找该名字的可执行文件。 */
function findExecutable(name) {
  const home = childEnv.HOME || process.env.HOME || '';
  const dirs = [];
  const push = (d) => { if (d && !dirs.includes(d)) dirs.push(d); };
  for (const d of (childEnv.PATH || '').split(':')) push(d.trim());
  for (const d of SHELL_HINTS) push(home ? join(home, d) : '');
  for (const d of SHELL_SYSTEM_DIRS) push(d);
  for (const dir of dirs) {
    const p = join(dir, name);
    if (isExecutableFile(p)) return p;
  }
  return undefined;
}
function ensureShell() {
  const explicit = (childEnv.DSH_OHOS_SHELL || '').trim();
  if (explicit) {
    if (isExecutableFile(explicit)) return; // 用户显式指定(可指向任意 shell), 信任
    console.error(`dsh-ohos: DSH_OHOS_SHELL 指向的 shell 不存在或不可执行: ${explicit} — 改为自动探测`);
    delete childEnv.DSH_OHOS_SHELL;
  }
  const bash = findExecutable('bash');
  if (bash) {
    // bash 存在但不在 PATH 上(如只在 $HOME/.harmonybrew/bin)时补进 PATH:
    // 这样 shell 工具与其它 `#!/usr/bin/env bash` 脚本都能按官方语义解析到它。
    const dir = dirname(bash);
    if (!(childEnv.PATH || '').split(':').includes(dir)) {
      childEnv.PATH = childEnv.PATH ? dir + ':' + childEnv.PATH : dir;
    }
    return;
  }
  const fallback = findExecutable('zsh') || findExecutable('sh');
  if (!fallback) {
    console.error('dsh-ohos: 找不到任何可用 shell(bash/zsh/sh) — bash 工具将不可用。');
    console.error('          请安装 bash 后重启, 例如: brew install bash');
    return;
  }
  childEnv.DSH_OHOS_SHELL = fallback;
  const dir = dirname(fallback);
  if (!(childEnv.PATH || '').split(':').includes(dir)) {
    childEnv.PATH = childEnv.PATH ? dir + ':' + childEnv.PATH : dir;
  }
  const name = basename(fallback);
  console.error(`dsh-ohos: 未找到 bash, shell 回退到 ${name}(${fallback})。`);
  console.error(name === 'sh'
    ? '          sh 只保证 POSIX 语法, bash 专属写法([[ ]]、数组等)不可用。'
    : '          zsh 兼容大部分 bash 语法, 但不会对未加引号的变量做分词。');
}
ensureShell();

const child = spawn(nodeBin, [...nodeArgs, DSLIB, ...args], { stdio: 'inherit', env: childEnv });
// 信号转发: 包装进程本身不持任何状态, 收到 SIGINT/SIGTERM(如 Ctrl-C、smoke/npm test 收尾)
// 必须原样转给真正的 dsh 子进程。否则包装进程退出后, 子进程被 reparent 到 PID 1 继续占用
// 端口存活(实测 npm test 收尾会留下孤儿 web 进程), 而它还可能持有 profiles/node_modules 写锁。
let forwarded = false;
const forward = (sig) => {
  if (forwarded || child.exitCode !== null) return;
  forwarded = true;
  try { child.kill(sig); } catch { /* ignore */ }
  // 收尾兜底: 5s 内没退出就强杀, 避免留下孤儿
  const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* ignore */ } }, 5000);
  if (typeof t.unref === 'function') t.unref();
};
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => forward(sig));
child.on('error', (e) => { console.error('dsh-ohos: 启动失败:', e.message); process.exit(1); });
child.on('exit', (code, sig) => process.exit(code === null ? (sig ? 1 : 0) : code));
