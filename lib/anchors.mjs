#!/usr/bin/env node
// dsh-harmonyos 升级预检: 逐文件核对 patch.mjs 的补丁锚点。
//
// fork 之后(fork-overrides 方案): 已 fork 的包安装时自带改动标记(HarmonyOS patch 等),
// 锚点(原始上下文)核对对它无意义 —— 逐文件跳过; 残余(未 fork, 仍由 patch.mjs 兜底)锚点
// 必须全部命中。官方 dsh 升级后残余锚点漂移会在这里被拦下, 而不是装完才炸。
//
// 用法:
//   node lib/anchors.mjs [DSH_DIR]      # 默认本包所在树
//   DSH_OHOS_NODE=... node lib/anchors.mjs /path/to/staging
// 退出码: 0=残余锚点全部命中, 1=有失配(需人工适配), 2=目标树缺失(目录不对)
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { locateDshDir } from './locate.mjs';

// ---- 目标树定位(与 patch/prune/启动器共用 lib/locate.mjs) ----
const DSH_DIR = process.argv[2] ? process.argv[2] : locateDshDir(dirname(dirname(fileURLToPath(import.meta.url))));
const NM = join(DSH_DIR, 'node_modules');

function locatePkgFiles(name, rel = 'lib/index.js') {
  const found = [];
  (function walk(dir, depth) {
    if (depth > 6) return;
    let ents;
    try { ents = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (!e.isDirectory()) continue;
      if (e.name === name) {
        const p = join(dir, e.name, rel);
        if (existsSync(p)) found.push(p);
        continue;
      }
      if (e.name !== '.bin') walk(join(dir, e.name), depth + 1);
    }
  })(NM, 0);
  return found;
}
function pkg(name, rel) {
  const all = locatePkgFiles(name, rel);
  return all.length ? all : [join(NM, '@deepseek-ai', name, rel ?? 'lib/index.js')];
}

// ---- 锚点表: 每条 = [标签, 文件, [锚点...]] ----
// 锚点可为字符串(子串) 或 RegExp。改动 patch.mjs 时必须同步此表。
// files: 某目标包的全部实例(npm 11 可能嵌套多份, 必须全部命中)。
function anchorSpecs() {
  const spec = [];
  const add = (label, files, anchors) => spec.push({ label, files, anchors });

  add('dsh-credentials-local::win32-guard', pkg('dsh-credentials-local'), [
    'if (process.platform === "win32") return;',
    '/* v8 ignore stop */',
  ]);
  add('dsh-session-persistence-jsonl::link→rename', pkg('dsh-session-persistence-jsonl'), [
    /(\t+)await link\(\s*tmp\s*,\s*finalPath\s*\);/,
    /(import\s*\{[^}]*?)\}\s*from\s*["']node:fs\/promises["'];/,
  ]);
  add('dsh-session-persistence-jsonl::publishCurrentExclusive 迁移发布', pkg('dsh-session-persistence-jsonl'), [
    /async function publishCurrentExclusive\(\s*staged\s*,\s*currentPath\s*,\s*internals\s*\)/,
    '\ttry {\n\t\tawait internals.fs.link(staged, currentPath);\n\t} catch (error) {\n\t\t/* v8 ignore else -- a non-collision filesystem error propagates unchanged. */\n\t\tif (isEEXIST(error)) return false;\n\t\t/* v8 ignore next -- the filesystem error is already complete. */\n\t\tthrow error;\n\t}',
  ]);
  add('dsh-permission-presets::shell→fs sandboxMode', pkg('dsh-permission-presets'), [
    /static\s+inject\s*=\s*(\[[^\]]*\])/,
    '"shell"',
    /ctx\.shell\.sandboxMode/,
  ]);
  add('dsh-attachment-local::补 copyFile import', pkg('dsh-attachment-local'), [
    /(import\s*\{\s*chmod,\s*)link(\s*,)/,
  ]);
  add('dsh-attachment-local::syncDirectory 挂载点 guard', pkg('dsh-attachment-local'), [
    '\t/* v8 ignore start -- Windows cannot exercise directory fsync; POSIX behavior tests enforce this peer. */\n\tconst handle = await open(path, constants.O_RDONLY);',
  ]);
  add('dsh-attachment-local::publishStaged link EPERM→rename', pkg('dsh-attachment-local'), [
    '\t\ttry {\n\t\t\tawait link(staged.path, target);\n\t\t} catch (error) {\n\t\t\t/* v8 ignore next -- Private same-filesystem directories make EEXIST the only recoverable link race. */\n\t\t\tif (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;\n\t\t\tif (await digestFile(target) !== staged.sha256) throw new AttachmentError("Stored attachment failed integrity verification.", "ATTACHMENT_CORRUPT");\n\t\t}\n\t\tawait unlink(staged.path);',
  ]);
  add('dsh-attachment-local::publishImmutableAlias 别名发布', pkg('dsh-attachment-local'), [
    /async function publishImmutableAlias\(\s*root\s*,\s*source\s*,\s*target\s*,\s*sha256\s*\)/,
    '\t\t\t/* v8 ignore next -- Private same-filesystem directories make EEXIST the only recoverable link race. */\n\t\t\tif (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;\n\t\t\tif (await digestFile(target) !== sha256) throw new AttachmentError("Stored attachment failed integrity verification.", "ATTACHMENT_CORRUPT");',
  ]);
  // 0.3.0 起 dsh-fs-local 的写入路径抽到 dsh-util-file-operations(createIfAbsent 仍用 link);
  // patch.mjs 的残余补丁随之改打新包，锚点守住 link() 那一处。
  add('dsh-util-file-operations::createIfAbsent link→rename', pkg('dsh-util-file-operations'), [
    /if \(options\.createIfAbsent === true\) try \{\n\t+await \(hooks\.linkFile \?\? fs\.link\)\(tempPath, path\);/,
  ]);
  // 0.3.0 起 token/cookie 鉴权从 dsh-client-connection 抽到 dsh-host-authentication-token(provider 化)；
  // 回环免 token 的兜底随之改打新包，锚点守住 authorizeIndex 的 401 尾部。
  add('dsh-host-authentication-token::authorizeIndex 401 尾部', pkg('dsh-host-authentication-token'), [
    '\tauthorizeIndex(req, res, secure = false) {',
    '\t\tthis.writeUnauthorized(req, res);\n\t\treturn false;\n\t}\n\texchange(req, res, secure, authority, renewal) {',
  ]);
  // patchSandboxPolicy 走全部实例(与 patch.mjs 的 allInstances 一致)。0.1.7 起该包不再 fork:
  // 上游把依赖改成精确钉版(peer 要求 0.1.7-rc.2), fork 的 -harmony.N 版本不再满足 → 去 fork 走残余补丁。
  add('dsh-sandbox-policy::defaultMode', pkg('dsh-sandbox-policy'), [
    'this.defaultMode = config.mode;',
  ]);
  // 0.2.2-rc.5 起 resolveRgPath 从 dsh-tool-fs-search 抽到 @deepseek-ai/dsh-util-ripgrep。
  add('dsh-util-ripgrep::DSH_RG_PATH', pkg('dsh-util-ripgrep'), [
    'const dependency = (await import("@vscode/ripgrep")).rgPath;',
  ]);
  add('node-addon-system::flock 原生绑定加载', pkg('node-addon-system', 'lib/flock.js'), [
    /const \{ platform, arch \} = process;/,
    /require\.resolve\(`@deepseek-ai\/node-addon-system-\$\{platform\}-\$\{arch\}\/package\.json`\)/,
    /binding = require\(join\(dirname\(manifest\), 'bin', filename\)\);/,
  ]);
  // dsh-client-resources: 浏览器加载的是 lib/client.js(非 lib/index.js), rel 需显式指定。
  // 0.2.2-rc.5 起 client.js 以压缩单行分发, 锚点用压缩后的字面量(仍能在未打补丁副本上命中)。
  add('dsh-client-resources::protocolOf 资源协议识别', pkg('dsh-client-resources', 'lib/client.js'), [
    'function protocolOf(address){',
    'return parsed.hostname===``?void 0:parsed.hostname.toLowerCase()}',
  ]);
  // node-addon-require-builtin: 非 @deepseek-ai scope 包, 平铺在 node_modules 根。
  // 0.1.6-alpha.2 起 runtime 解析必经, 无鸿蒙二进制 → patch.mjs 打 JS 回退; 锚点守住原生入口行。
  add('node-addon-require-builtin::createEntryApi 原生入口', pkg('node-addon-require-builtin'), [
    "const api = createEntryApi(node_path_1.default.resolve(__dirname, '..'));",
  ]);
  // 0.17.1 起: 系统不再保证自带 bash(新版 devbox 移除 hnp bash → `spawn bash ENOENT`),
  // 残余补丁把 argv[0] 换成启动器探测的 DSH_OHOS_SHELL; 锚点守住官方 `bash -c` argv 构造处。
  add('dsh-bash-local::program.executable', pkg('dsh-bash-local'), [
    '\tget program() {\n\t\treturn {\n\t\t\tdialect: "bash",\n\t\t\texecutable: "bash"\n\t\t};\n\t}',
  ]);
  add('dsh-bash-sandbox::confine argv', pkg('dsh-bash-sandbox'), [
    '\tconfine(command, policy, signal) {\n\t\treturn this.ctx.sandbox.confine([\n\t\t\t"bash",',
  ]);
  return spec;
}

// 打补丁后的标记: 文件出现即说明该文件已被 patch.mjs 改过 / 已是 fork 包产物,
// 锚点(原始上下文)核对对它无意义 —— 逐文件跳过, 只核对残余(未 fork)锚点。
const PATCH_MARKERS = [
  'HarmonyOS patch',
  'HarmonyOS /storage mounts reject hard links',
  'HarmonyOS no-op memory flock',
  'DSH_RG_PATH',
  'DSH_OHOS_FORCE_DANGER',
  'DSH_OHOS_SHELL',
];

function main() {
  console.log(`预检目标树: ${DSH_DIR}`);
  if (!existsSync(join(NM, '@deepseek-ai', 'dsh', 'package.json'))) {
    console.error(`✗ 未找到 ${join(NM, '@deepseek-ai', 'dsh', 'package.json')} — 目录不对?`);
    process.exit(2);
  }
  const dshVer = (() => { try { return JSON.parse(readFileSync(join(NM, '@deepseek-ai', 'dsh', 'package.json'), 'utf8')).version; } catch { return '?'; } })();
  console.log(`官方 dsh 版本: ${dshVer}`);

  let failed = 0;
  let checked = 0;
  let skipped = 0;
  for (const { label, files, anchors } of anchorSpecs()) {
    for (const file of files) {
      if (!existsSync(file)) { console.log(`✗ ${label}: 文件缺失 ${file}`); failed += 1; continue; }
      const txt = readFileSync(file, 'utf8');
      if (PATCH_MARKERS.some((m) => txt.includes(m))) { skipped += 1; continue; }
      for (const a of anchors) {
        checked += 1;
        const ok = a instanceof RegExp ? a.test(txt) : txt.includes(a);
        if (!ok) {
          failed += 1;
          console.log(`✗ ${label}\n    文件: ${file}\n    锚点: ${JSON.stringify(String(a).slice(0, 120))}`);
        }
      }
    }
  }
  console.log('');
  if (failed === 0) {
    console.log(`✅ 核对 ${checked} 个残余锚点全部命中, 跳过 ${skipped} 个已 fork/已 patch 文件 — dsh@${dshVer}`);
    console.log('  fork 包(diff 即真值)自带改动标记, 无需锚点核对; 残余锚点保证 patch.mjs 兜底路径可用。');
    process.exit(0);
  }
  console.log(`❌ ${failed}/${checked} 处残余锚点失配`);
  console.log('      需按上面每处文件/锚点人工适配 patch.mjs 后再打补丁。');
  process.exit(1);
}

main();
