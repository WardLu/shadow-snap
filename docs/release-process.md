# Shadow Snap Release Process

## 当前发布流程（2026-10-18 起）

Shadow Snap 按 `shadow-devkit/templates/` 的矩阵标准发布：本地 CI 把关推送，唯一脚本把关部署。Vercel Git 自动部署对所有分支关闭（`vercel.json` 的 `git.deploymentEnabled=false`），Git push 不会创建任何部署。

```bash
# 1. 本地等价 CI（矩阵标准 v2）：在干净工作区按 config/local-ci.json 运行检查（包含全部 admissionCommands，另加 gitleaks 扫描与编辑器、SEO、门禁测试），
#    通过后写入 <git-common-dir>/local-ci/<HEAD>.json；npm run ci:check 只运行检查、不写凭据
npm run ci

# 2. 推送 production（.githooks/pre-push 要求该提交已有通过的本地 CI 记录；tag 必须是 vX.Y.Z）
git push origin production

# 3. 在 production 上发布
npm run release:production   # = bash scripts/release/deploy-production.sh
```

开发时可用 `npm run test:app` 单独运行编辑器回归与固定种子模糊测试。`npm run ci:check` 和完整的 `npm run ci` 都会运行这组测试。发布合约的成功用例会模拟候选部署和两个生产域名，逐一核对完整清单。失败用例只取首页和目标资源，仍执行实际的读取、重试和失败判断。生产脚本每次都校验完整清单。

启用钩子：`git config core.hooksPath .githooks`（`pre-commit` 拦截凭据文件，`pre-push` 校验本地 CI 记录与 tag 格式）。

本地等价门禁和发布脚本基于维护者的私有工具库 shadow-devkit 的模板与标准（`docs/standards/ci-local-gate.md`，外部读者无法访问）。最近一次整体同步是 2026-11-23（标准 v2.9）；2026-12-02 按标准 v2.10 单独同步了 `scripts/ci/secrets-scan.mjs`。以下文件与模板逐字节一致：`scripts/ci/local-ci.mjs`、`scripts/ci/secrets-scan.mjs`、`.githooks/pre-commit`、`.githooks/pre-push`、`scripts/release/transport-policy.mjs`、`run-admission-commands.mjs`、`vercel-project-binding.mjs`；`deploy-production.sh`、`release-config.mjs`、`site-content-functions.sh` 按模板结构改写，保留本项目派生的逐字节验收清单。凭据为 v2，绑定提交、tree、检查清单哈希和每项检查结果；运行前后工作区都必须干净，检查只继承白名单环境变量。清单只来自已提交的 `config/local-ci.json`，用 `include: ["admissionCommands"]` 引用 `config/release-production.json`，不另抄一份；`tests/ci/local-ci-config.test.mjs` 防止清单漏掉准入命令或测试套件。`pre-push` 调用 `node scripts/ci/local-ci.mjs verify <sha>` 校验，不再自行解析记录；旧 v1 记录（`record-local-ci.mjs` 写入）不再被接受，需要重新运行 `npm run ci`。清单另含 gitleaks 历史扫描（`secrets-scan`，使用默认规则，要求 8.30.1）。首次全量扫描通过后，如果工具、参数和规则不变且历史记录仍有效，包装脚本会增量扫描新提交。距上次全量扫描满 168 小时后重新全量扫描。它经 `scripts/ci/secrets-scan.mjs` 运行，带 `--log-opts=--exclude=refs/t3/orchestration-v2/checkpoints/* --all --full-history --diff-filter=tuxdb --diff-merges=remerge`，排除 T3 Code 给整个工作区（含未跟踪文件）存快照的检查点引用。排除检查点引用的前提是它们只在本机、从不推送；配置镜像推送（`git push --mirror`）或覆盖 `refs/t3/` 的推送 refspec 之前，要先改扫描范围。合并提交本身的改动也会被扫描（需要 git ≥ 2.36）；git 读取历史出错或异常退出时，gitleaks 本身仍会退出 0，包装脚本则判扫描不完整、门禁失败；它只接受已核实的 gitleaks 版本（目前 8.30.1）。目前历史没有命中，所以没有 `.gitleaks.toml` 和 `.gitleaksignore`。以后确需放行时，按矩阵标准第 2 节同时限定路径和完整值，并复制 devkit 的 `templates/ci/gitleaks-allowlist.test.mjs` 核对边界。

`deploy-production.sh` 的 8 步，任一步失败即退出 1，无绕过开关：

1. 按 `.nvmrc` 挂载 `mise` 的 Node，并断言主版本一致。
2. `release-config.mjs check` 校验 `config/release-production.json`（fail-closed）；脚本只通过 `release-config.mjs get <key>` 读取参数。
3. 发布门禁：工作区干净（含未跟踪文件）、当前分支是 `productionBranch`（`production`）、`HEAD` 等于 fetch 后的 `origin/production` 且等于 `git ls-remote` 读到的远端值。第一次通过时锁定这个提交；准入后、上传前、上传后和 promote 前各复核一次，HEAD 或远端变了就中止。
4. 准入前，`scripts/ci/disk-space.mjs` 检查仓库与临时目录所在卷各有至少 3 GiB 可用空间。随后 `run-admission-commands.mjs` 以环境变量白名单和临时 `HOME` 复跑 `admissionCommands`（`npm ci --ignore-scripts`、release 门禁测试、`validate-static-site.mjs`），跑完工作区必须仍然干净。
5. `vercel-project-binding.mjs` 核对 Team/Project 身份后 `vercel pull`（关闭 Vercel CLI 遥测）。
6. 把锁定提交写成临时目录（直接写 blob 原始字节，不走 checkout），在这个目录里运行 `vercel deploy --prod --skip-domain`（CLI 从启动目录读取 `vercel.json`），触发 Vercel 侧远程构建：工作区里的未跟踪、被忽略文件和上传期间的改动都不会进入部署。然后用 `vercel curl --deployment` 对候选部署做逐字节预检；不一致即中止，生产域名不动。
7. 回读部署身份（项目、团队、`READY`、`production`、`releaseCommitSha`）后 `vercel promote`。
8. 两个生产域名（`snap.shadow.wang`、`sie.shadow.wang`）重复逐字节比对，并验收 `acceptance.path` 直接返回 200（不跟随重定向）、带齐 `acceptance.requiredHeaders`、正文包含 `acceptance.bodyIncludes`。成功输出 `线上版本 = 提交 <SHA>`。

`config/release-production.json` 的 `matrixBroadcast` 为 `true`：发布成功后，如果主仓库的同级目录里有 `shadow-portal/scripts/matrix/check-or-sync-matrix.mjs`，脚本会运行它的 `--sync`，改写 Portal 的本地文件；这一步失败只告警，不影响已经完成的发布。

约束：

- **必须远程构建**：只有平台构建的部署才有 `/_vercel/*` 注入路由（Web Analytics 依赖它），不得改回 `vercel build` + `--prebuilt`。
- **必须 `--prod` 部署**：项目关闭了 Auto-assign Custom Production Domains，对 preview 部署 promote 只会新建一个没有域名的 production 部署，线上原地不动（2026-09-18 事故，见历史记录）。
- **验收清单由事实源派生**：`scripts/seo/site-artifact-manifest.mjs` 从静态校验与多语言页面生成器派生清单（各语言页 HTML、JS/CSS、静态导入和按需导入的本地模块、sitemap、robots、引用的本地品牌资源，以及本地样式表 `url()` 引用的字体），比对 HTTP 200、无重定向、MIME 与提交字节，不另维护白名单。
- **网络读取只重试瞬时失败**：第 6、8 步的逐字节比对和域名验收都经过 `fetch_code`（`scripts/release/site-content-functions.sh`），由 `transport-policy.mjs` 判定：只有命令退出 0 且 HTTP 200 才算成功；没有 HTTP 响应（`000`，如 TLS 握手断开）、HTTP 200 但传输中断（curl exit 18/28/56）或 HTTP 408/429/500/502/503/504 时最多尝试 3 次，按 `Retry-After` 或指数退避等待；其他状态（如 404）、请求发出前就失败的命令和重试用完后的失败立即中止。
- **只读复核**：`bash scripts/release/verify-site-content.sh <URL> <SHA> [public|deployment]` 对候选部署或生产域名重复同一比对，不部署、不改别名。
- **回滚**：也走发布门禁：在 `production` 上提交 `git revert`、跑 `npm run ci` 并推送后重新运行发布脚本（不得强推改写 `production`）。不要绕过发布脚本直接调用 `vercel promote`：那样既不锁定提交，也不做逐字节验收。

### 限制

仓库公开。GitHub ruleset 禁止删除和强推 `main`、`production`，`main` 必须经 PR 合并，并且必须通过托管 CI；只有管理员能新建分支和 tag。但 GitHub 服务端不校验本地 CI 记录，有写权限的人仍可以快进更新 `production`。

托管 CI（`.github/workflows/ci.yml` 的 `gate` 任务）在目标为 `main` 的 PR，以及 `main`、`production` 的推送上运行 `npm run ci:check`，与本地 `npm run ci` 是同一份清单，gitleaks 锁定为 8.30.1。它只是额外的一道检查，不替代本地门禁：
- `production` 不设必需检查。workflow 只在 `production` 更新**之后**才运行，没法在推送前给出结果；推送 `production` 仍然要有本地 CI 记录，发布脚本也照常复跑准入命令。
- 外部 PR 的检查结果可信度有限：PR 可以同时改掉检查本身，所以“检查通过”只说明这个 PR 自己定义的检查通过了。批准外部贡献者的 workflow 运行之前，以及合并之前，先读该 head SHA 的完整 diff。下面这些路径决定了检查实际执行什么，有改动就逐行审过：`.github/workflows/`、`package.json`、`package-lock.json`、`.nvmrc`、`scripts/`、`config/`、`tests/`、`.githooks/`、`.gitleaks.toml`、`.gitleaksignore`，以及检查会执行或导入的任何代码（如 `seo-content.mjs`、`translations.mjs`）。合并时锁定已审过的 head SHA。
- workflow 只用 `pull_request` 触发（不用 `pull_request_target`），令牌只读，仓库不配置任何 secret，第三方 action 钉到完整的提交 SHA。`pre-push` 只是本地钩子，`--no-verify`、其他主机和 GitHub UI 可绕过它；不可绕过的是部署侧：发布脚本只部署已推送到 `production` 的干净提交，并在部署前复跑准入命令。Tag、Release、合并 PR、推进 `production` 与部署仍各自需要明确授权。

### Vercel 项目身份校验

发布入口以 `config/release-production.json` 为项目与团队身份的唯一事实源。缺少本地 `.vercel/project.json` 时按配置创建；已有链接或 `VERCEL_PROJECT_ID` / `VERCEL_ORG_ID` 与配置冲突时立即中止，不覆盖错误链接、不创建替代项目。先核对冲突来源和正式项目 ID，再修复本地环境。

`pull` 后及上传前再次核对链接，Promote 前回读部署所属项目、团队和 Ready/Production 状态。校验失败不得手工 Promote 或直接调用部署 CLI 绕过；本地测试使用合成数据和 CLI mock，不触发实际部署。

## 历史记录

仓库以单一根提交重新开源。此前的发布回执（部署 ID、逐项验收明细）和 PR #1–#78 保存在私有存档仓库；下面只保留仍然影响当前流程的结论。

- **2026-10-18**：移除本地 Release Controller（`release:*` 子命令、一次性能力令牌、`config/controller-files.sha256`、`release.yml` workflow），改用 devkit 标准流程：本地 CI 把关推送，唯一脚本把关部署。
- **2026-09-18**：
  - 生产只从 `production` 发布，不再从 `main` 头部发布；脚本在联网前强制执行三项门禁，并复跑 `admissionCommands`。
  - promote 静默失败：此前先发 preview 部署再 promote，域名没有切换，脚本却报告成功，被逐字节比对拦下。第 6 步因此改为 `vercel deploy --prod --skip-domain`。
  - Web Analytics：生产发布改为 Vercel 侧远程构建；`--prebuilt` 部署拿不到平台注入的 `/_vercel/*` 路由。insights 脚本标签需要带 `data-sdkn`/`data-sdkv`。
- **发布面收敛（v1.1.9）**：`.vercelignore` 排除 `scripts/`、`tests/`、`config/`、`docs/`、`.github/`、`AGENTS.md` 等内部内容，线上对应路径返回 404。运维须知：`vercel.json` 一旦手写 `routes`，`headers` 自动注入会停用（安全响应头全部消失），需要路由阻断时必须把响应头一并写入 `routes`；`rewrites` 与 `headers` 可以安全共存。
