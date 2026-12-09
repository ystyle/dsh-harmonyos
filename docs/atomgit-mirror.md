# 镜像到 AtomGit

> 背景：开源鸿蒙 PC 社区要求**文章里出现的代码托管品牌统一用 AtomGit**（不要用 GitCode）。
> 我们的真值仓库在 GitHub（CI / fork 发布都在那边），所以这里做**只读镜像**：
> GitHub 仍是开发主仓，AtomGit 是对外的镜像地址，用于社区文章与国内访问。

目标仓库：<https://atomgit.com/ystyle/dsh-harmonyos>（账号 `ystyle` 已存在）

## 1. 新建仓库（一次）

在 AtomGit 网页端新建一个**公开**仓库，名称 `dsh-harmonyos`：

- 不要勾选「初始化 README / .gitignore / LICENSE」（避免与已有历史冲突）
- 描述建议：`DeepSeek Harness 的 HarmonyOS 适配发行版：一条命令在鸿蒙 PC 上跑起 AI 编程代理`
- 标签建议：`HarmonyOS` `OpenHarmony` `鸿蒙PC` `AI` `CLI`

如需走社区通道，可在 <https://atomgit.com/OpenHarmonyPCDeveloper> 申请新建项目。

## 2. 添加 remote 并首次推送

```bash
cd /storage/Users/currentUser/dsh-harmonyos
git remote add atomgit https://atomgit.com/ystyle/dsh-harmonyos.git
git push atomgit main --tags
```

> AtomGit 的 HTTPS 推送需要账号的**个人访问令牌**（用户名 + 令牌，或按网页提示的登录方式）。
> 若你的系统 git 里配了指向 GitHub 的失效代理（见 AGENTS.md §9），推送 AtomGit 时可能要临时清掉：
> `git -c "http.https://atomgit.com/.proxy=" push atomgit main --tags`

## 3. 以后每次发版同步

发布流程（AGENTS.md §8）末尾加一步就行：

```bash
git push origin main --tags     # GitHub：触发 ci.yml / publish.yml
git push atomgit main --tags    # AtomGit：只同步代码与 tag（AtomGit 不跑我们的 CI）
```

确认镜像状态：

```bash
git ls-remote atomgit | head -5
```

## 4. 约定

| 事项 | 约定 |
|---|---|
| 主仓 | GitHub（`ystyle/dsh-harmonyos`）—— CI、fork 发布、npm 发布都在这里 |
| 镜像 | AtomGit（`ystyle/dsh-harmonyos`）—— **只读**，不接收 PR |
| 文章/README 引用 | 社区文章里统一给 AtomGit 链接；npm 包名照常 |
| 品牌禁词 | 不要出现 GitCode（社区征集第 9 条硬性要求） |

## 5. 文章里可以直接用的两句

- 发行版仓库（AtomGit）：<https://atomgit.com/ystyle/dsh-harmonyos>
- npm 包：<https://www.npmjs.com/package/dsh-harmonyos>
