# 无 npm 凭据时用 staging 装机（本地 tarball 版）

> 场景：`@dsh-harmonyos/*` fork 与 `preset-harmonyos-chat` **还没发布到 npm**（例如机器上的 npm token
> 失效、暂时申请不到新 token），但你需要在真机上跑新版官方 dsh。
> 做法：把 fork/bundle 打成**本地 tarball**，用 `file:` 依赖装进 staging 目录，验证通过后用
> `scripts/switch-to-staging.sh` 原子切到生产位置。

## 1. 准备 tarball（仓库根执行）

```sh
FO=$PWD/.forks-out; OUT=$HOME/.cache/dsh-forks-tgz; rm -rf "$OUT"; mkdir -p "$OUT"
for d in dsh-session-persistence-jsonl dsh-attachment-local node-addon-system dsh-client-resources dsh-credentials-local; do
  (cd "$FO/$d" && npm pack --silent --pack-destination "$OUT" >/dev/null)
done
(cd presets/harmonyos-chat && npm pack --silent --pack-destination "$OUT" >/dev/null)
ls -1 "$OUT"
```

> fork 目录由 `npm run sync-forks` 生成；bundle 版本必须与主包锁步（`presets/harmonyos-chat/package.json`）。

## 2. 建 staging 树

```sh
LIB="$HOME/.harmonybrew/lib/node_modules"; STAGING="$LIB/dsh-harmonyos-staging"
[ -e "$STAGING" ] && mv "$STAGING" "$STAGING.bak-$(date +%Y%m%d-%H%M%S)"
mkdir -p "$STAGING"
tar -C "$PWD" --exclude=node_modules --exclude=.git --exclude=.forks-out -cf - . | tar -C "$STAGING" -xf -
rm -f "$STAGING/package-lock.json"    # 仓库 lockfile 还指着旧 fork，先删掉
```

把 `package.json` 里 6 个 `npm:@dsh-harmonyos/...@x` 依赖改成 `file:<tarball 绝对路径>`：

```sh
python3 - "$STAGING" <<'PY'
import json, os, sys
staging = sys.argv[1]; tgz = os.path.expanduser('~/.cache/dsh-forks-tgz')
m = {
 '@deepseek-ai/dsh-session-persistence-jsonl': 'dsh-harmonyos-dsh-session-persistence-jsonl-<ver>.tgz',
 '@deepseek-ai/dsh-attachment-local':         'dsh-harmonyos-dsh-attachment-local-<ver>.tgz',
 '@deepseek-ai/node-addon-system':            'dsh-harmonyos-node-addon-system-<ver>.tgz',
 '@deepseek-ai/dsh-client-resources':         'dsh-harmonyos-dsh-client-resources-<ver>.tgz',
 '@deepseek-ai/dsh-credentials-local':        'dsh-harmonyos-dsh-credentials-local-<ver>.tgz',
 '@dsh-harmonyos/preset-harmonyos-chat':      'dsh-harmonyos-preset-harmonyos-chat-<ver>.tgz',
}
p = os.path.join(staging, 'package.json'); d = json.load(open(p))
for k, f in m.items(): d['dependencies'][k] = 'file:' + os.path.join(tgz, f)
open(p, 'w').write(json.dumps(d, ensure_ascii=False, indent=2) + '\n')
PY
```

`file:` 依赖仍然按**依赖名**落位（`node_modules/@deepseek-ai/dsh-session-persistence-jsonl`），
包内部 name 是 `@dsh-harmonyos/...` —— 与 registry 别名行为一致，已验证。

## 3. 安装 + 打补丁 + 验证

```sh
cd "$STAGING"
export NODE_OHOS="$(brew --prefix)/opt/node/bin/node"
npm install --ignore-scripts --no-audit --no-fund
node lib/patch.mjs patch && node lib/prune.mjs
node lib/anchors.mjs                 # 残余锚点必须全命中
node scripts/preset-sync.mjs --check
node scripts/preset-check.mjs
DSH_HOME=$HOME/.cache/stg-home-fresh node scripts/smoke.mjs
```

## 4. 切换（原子 rename）

```sh
bash scripts/switch-to-staging.sh            # 干跑：看两边的版本/marker/补丁标记
bash scripts/switch-to-staging.sh --apply    # 真正切换（生产目录被移成 dsh-harmonyos.bak-<时间戳>）
# 然后重启 dsh-ohos
```

出问题回滚：`bash scripts/switch-to-staging.sh --rollback --apply`

## 5. 恢复正式发布

拿到 npm 凭据后，按 CHANGELOG/AGENTS §8 正常发布 fork + bundle + 主包，
再用 `npm i -g dsh-harmonyos@<ver> --ignore-scripts` 覆盖 staging 这套本地 tarball 装机。
