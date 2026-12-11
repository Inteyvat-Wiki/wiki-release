# wiki-release

Inteyvat Wiki 的发布编排工具。GitHub Actions 负责构建；生成机执行 wiki-data；预览控制机验收并回写 GitHub；正式控制机只晋升已验收的同一份应用和数据。这里不存游戏资源、站点数据、令牌、证据回执或部署主机私有配置，也不发布 npm 包。

## 自动接力

1. 先保护两个仓库的 main，并把本仓改动合入 main。用新的完整提交 SHA 更新生成机、预览机、正式机的 `trust.workflowSha`，以及 wiki-data 的 `WIKI_RELEASE_TOOLING_SHA` 和两个门禁环境 `WIKI_RELEASE_GATE_CONFIG` 中的 `trust.workflowSha`。各控制机安装同一受信提交。此前的候选不会被新版接力程序领取。单独合入 wiki-data 门禁改动后再开修改发布锁的 PR。
2. 新建仅安装到 wiki-release 的 GitHub App（Actions 读写），将 Client ID 和 PEM 私钥存入 wiki-data 的 `release-dispatch` 环境：`WIKI_RELEASE_BUILD_APP_CLIENT_ID`、`WIKI_RELEASE_BUILD_APP_PRIVATE_KEY`。只允许 main，不必另设审批。仓库变量 `WIKI_RELEASE_ENABLED`、`WIKI_RELEASE_AUTO_BUILD` 均设为 `true`。保留 release-build 的必需审阅；审批时按运行标题复核 PR 与 HEAD。release-verify 和 release-promote 若另设审阅，中间仍会停下来。不要给预览端的反向 dispatcher 增加本仓权限。
3. 在各主机用受限服务账户常驻运行下面的命令。三个角色的 `--since` 使用同一个固定 UTC 启用时间，替换下例日期，须早于首个待领取 run 的创建时间；不要在重启时滚动它。预览端需要 `verifyWorkflow: "release-gate.yml"` 和 `githubApps.dispatcher`，生成机继续使用独立隔离环境与本地输入锁。正式端设置数字 `gateAppId`（与 wiki-data 的 `WIKI_RELEASE_GATE_APP_ID` 相同），只给 reader、验签公钥和必要的生产 hooks，不复制预览签名私钥。管理令牌按各自配置注入，保持生成机到预览管理入口的受控网络通路。示例中的控制机路径只作参考。

```sh
node bin/watch.mjs preview --config /etc/wiki-release/preview.local.json --since 2026-12-11T00:00:00Z --apply
node bin/watch.mjs export --config C:/release-config/export.local.json --since 2026-12-11T00:00:00Z --apply
node bin/watch.mjs promote --config /etc/wiki-release/production.local.json --since 2026-12-11T00:00:00Z --apply --listen 14789
```

4. 可选 webhook：为正式端进程注入独立的 `WIKI_RELEASE_WEBHOOK_SECRET`（至少 32 字符的高熵随机密钥）；通过 HTTPS 反向代理只转发 `POST /hooks/wiki-release` 到 127.0.0.1:14789 同路径，保留原始请求体和 GitHub 事件、投递、签名头。wiki-data → Settings → Webhooks 添加该 HTTPS URL，类型 application/json，Secret 使用同一密钥，SSL 验证开启，仅选 **Workflow runs**。仅收到签名有效的 main 推送门禁成功事件才提前检查；不使用通知传入的 run ID 或命令。没有公网入口就去掉 `--listen 14789`，每分钟主动检查仍会执行，生成机不需要 Webhook。回执库不用工作流或 webhook。
5. 先用测试候选验证预览、上传、搜索索引及完整 API/UI 验收，确认独立检查绑定当前 HEAD。正式晋升只认 main 最新 merge commit、指定 App 的检查与签名 promotion.json；生产使用已验收的应用和数据。不要同时排多个发布 PR：预览与导出仅领取最新成功构建，不回退旧候选。新提交需要重新批准，手动重试候选用新的 Run workflow（不是 Re-run jobs）。

不带 `--listen` 可加 `--once` 交由本机定时任务调度，仍会执行真实部署。首次产生副作用前在 `stateDir/automation/<角色>/<run>.attempt` 记账，完成后写入 .done。相同 run 不重复执行。出现 needs-review 时查看控制机日志并用下方单次命令核对/补跑，不能盲删标记。断电遗留的 claim.lock 只在确认没有执行进程后处理。停止常驻进程可暂停自动领取；仅关闭 WIKI_RELEASE_AUTO_BUILD 只能阻止新构建排队，不取消已批准工作。

## 手动发布与补跑

1. 在 wiki-data 的组织内分支更新 `release/lock.json`，按 [wiki-data 的锁维护说明](https://github.com/Inteyvat-Wiki/wiki-data/tree/HEAD/release)填写完整提交和真实输入的 SHA-256。不要把 wiki-data 自己的 SHA 写入锁；构建会记录 PR 的 HEAD。构建和门禁核对提交对象是否匹配所锁的 Git SHA，不要求提交带 GPG 签名。
2. 在 GitHub 的 **Build release candidate** 手动运行，选择本仓受保护的 `main`，填发布 PR 编号和精确 HEAD。Actions 打包四个 npm 归档和 Linux Wiki；测试通过后，把签名候选清单作为 `candidate-evidence`、将包作为 `release-payload` 同次上传。其归档版本目前按组织四个 `0.1.0` 包固定。
3. 在预览控制机用 `preview --apply --run RUN_ID`。它验证 GitHub 证明与仓库签名，下载 Wiki 应用、准备预览站并签发就绪回执，然后等完整数据上传。
4. 在生成机先运行 `export --run RUN_ID`，检查所选环境。确认后加 `--apply`；命令下载同次 Actions 的包，复用 wiki-data 的本地包安装和全量导出，在发布包内加入证明，然后通过预览管理地址上传。账号需要信任本次候选代码；生产使用专用 Windows 生成环境或把整条命令放入单次运行的隔离 VM，不能把过滤环境变量当作沙箱。
5. 预览控制机校验落盘文件清单和导出证明，等对应 releaseId 的索引就绪，跑全量 API / Puppeteer，上传签名回执并触发 wiki-data 的门禁。合并通过的发布 PR 后，可信的 GitHub workflow 验明合并对象并签发晋升指令。正式机以 `promote --apply --run RUN_ID` 领取指令并部署。生产入口可以由受信任的任务调度器按已批准的构建 run 启动，不扫描或执行任意 PR。

```sh
node bin/wiki-release.mjs preview --config /etc/wiki-release/site.local.json --run 123 --apply
node bin/wiki-release.mjs export --config C:/release-config/export.local.json --run 123
node bin/wiki-release.mjs export --config C:/release-config/export.local.json --run 123 --apply
node bin/wiki-release.mjs promote --config /etc/wiki-release/site.local.json --run 123 --apply
```

也可以用 `--candidate FILE --attestation FILE` 代替 `--run` 做离线证据交接；包下载与 PR 核对仍需要 GitHub。导出完成但传输中断时，用同一个 run 重试：客户端先和预览站的实际 releaseId 对账，不会重复上传已提交的数据。候选或基线不符、上传超限、签名失败、缺图、未完成检查或索引串版本都不会签发成功回执。索引和验收失败会回写签名失败状态，详细日志留在受保护的控制机目录；本版使用单候选、不可覆盖回执，失败或过期后使用新 Actions run，不手改 GitHub 回执或站点指针。中断留下的空 `.lock` 目录只能在确认进程已停止后人工移除。正式晋升完成前不要再向 wiki-data 的主分支合并其他变更；已不是主分支最新提交的发布合并不会被自动晋升。

## 初次接线

- 环境需要 Node ≥22.18（Actions 固定 Node 24）、Git、GitHub CLI；Linux 下载 ZIP 需要 `libarchive-tools`（`bsdtar`），Windows 使用系统 `tar.exe`。预览测试另外需要固定版本的 Wiki 测试 checkout、已安装的测试依赖和 Chromium。单独核对部署机磁盘，保留新旧快照及两个搜索索引的空间。
- 建独立私有回执库，例如 `Inteyvat-Wiki/wiki-release-receipts`，先用不含工作流的初始提交建立主分支。回执 Release 的 tag 由候选摘要生成，文件不可通过脚本覆盖。发布端使用 GitHub App 安装令牌，不需要个人 PAT。
- 分别生成 **导出签名、预览回执、生产晋升** Ed25519 密钥。私钥只放各自的控制环境；可信配置指定公钥以及经审查的构建 workflow 提交。配置 `release-build` 的人工环境确认，限制为本仓受保护的 `main`。
- 先把本仓工具推到受保护的 `main`，并将 wiki-data 的工作流合入其 `main`（首次接线不提交实际发布锁）。在 wiki-data 的仓库变量设置 `WIKI_RELEASE_TOOLING_SHA` 为已审查并推送的本仓完整提交，禁止使用浮动分支。分别创建只允许受保护 `main` 的 `release-verify` 与 `release-promote` Actions 环境；只向晋升环境放晋升私钥。保护 wiki-data 的工作流和发布锁。wiki-data 的门禁默认不启用，见下表。
- 安装专用 GitHub App 到 wiki-data，只给它 Checks 写权限。记录数字 **App ID** 到 `WIKI_RELEASE_GATE_APP_ID`，**Client ID** 和私钥放到验收环境。先配置齐全部环境并以 `WIKI_RELEASE_ENABLED=true` 试跑普通 PR 和发布候选，再把 `release/full-verification` 设为仅来自该 App 的必需检查。开启严格 base 更新；发布 PR 只用保留两亲本的 merge commit。普通 PR 的分类任务不 checkout PR 代码。

| GitHub App | 安装和仓库权限 |
| --- | --- |
| `release-reader` | 在组织中只选 `wiki-release`、`wiki-data`、回执库、`wiki`、`wiki-server`、`wiki-contracts`、`resource-tools`、`GenshinData-scripts` 和 `genshin-db`。授权 **Actions、Attestations、Checks、Contents、Pull requests: Read-only**。 |
| `release-receipts` | 只装到回执库，授权 **Contents: Read and write**。用于预览签收和正式晋升指令。 |
| `release-dispatch` | 可选。只装到 `wiki-data`，授权 **Actions: Read and write**。仅供预览控制器自动触发门禁。 |
| `deploy-checker` | 沿用已有 App，只装到 `wiki-data`，授权 **Checks: Read and write**。私钥只放验收环境，不放生成机或预览机。 |

这些 App 自身无须配置 webhook；正式机可选的通知使用 wiki-data 仓库 webhook。建议为每个使用环境单独产生同一 App 下可撤销的 PEM 私钥。Actions 每次运行签发临时令牌；本机与控制机只保存 Client ID 和私钥文件路径，运行时签发并续期，不写入日志或数据包。

| wiki-data 环境 | Secrets |
| --- | --- |
| `release-verify` 和 `release-promote` | `WIKI_RELEASE_GATE_CONFIG`（见[示例](config/gate.example.json)）、`WIKI_RELEASE_EXPORT_PUBLIC_KEY`、`WIKI_RELEASE_PREVIEW_PUBLIC_KEY`、`WIKI_RELEASE_READER_APP_CLIENT_ID`、`WIKI_RELEASE_READER_APP_PRIVATE_KEY` |
| 仅 `release-verify` | `WIKI_RELEASE_GATE_CLIENT_ID`、`WIKI_RELEASE_GATE_PRIVATE_KEY` |
| 仅 `release-promote` | `WIKI_RELEASE_PROMOTION_PRIVATE_KEY`、`WIKI_RELEASE_RECEIPTS_APP_CLIENT_ID`、`WIKI_RELEASE_RECEIPTS_APP_PRIVATE_KEY` |

验签基于经审查的工作流完整 SHA 和签名，不依赖 PR 配置。GitHub Actions 环境、App、主分支规则和服务账户需由环境管理员配置；本仓脚本不会改这些设置。

[Windows 示例](config/export.example.json) ｜ [控制机示例](config/site.example.json) ｜ [Linux 槽位示例](config/linux-slots.example.json)

生成机和正式控制机只需要 `githubApps.reader`；预览控制机需要 `reader`、`receiptsWriter`，以及使用自动触发时的 `dispatcher`。要先手动测试门禁，从控制机配置移除 `verifyWorkflow` 和 `githubApps.dispatcher`。预览上传签名回执后，输出会给出 `buildRunId` 和 `receiptSha256`，用这两个值在 wiki-data 的 **Release gate** 工作流中手动运行。Unix 上 App 私钥应为 0600，Windows 上应放入仅控制账户可读的目录。

`export.inputs` 的键要和锁完全一致，值是本地绝对文件路径。用实际使用的资产表、AnimeStudio 归档和客户端资源清单作锁。锁、签名导出证明、验收回执、晋升指令及 GitHub 检查均列出 `versions.client` 和 `versions.animeStudio`；文件哈希仍用于完整性校验。客户端资源根须位于真实安装目录下，以便读取 `config.ini` 的 `game_version`；生成机实际使用的 AnimeStudio CLI、程序集和运行配置须与归档一致。**清单相符不表示脚本重新散列了清单列出的整个客户端**。原始游戏 Git 工作树必须干净且恰好在锁定 SHA，wiki-data 配置必须指向同一工作树并准备快照，不允许用另一个预生成快照绕过锁。站外上传使用 HTTPS 或已建立的 SSH 回环隧道，预览与生产令牌不能互用。

## Linux 控制机

参考 [ops](ops/) 提供 `linux-slot.mjs`、槽位启动器、正式网关、systemd 单元。启用前由运维建立独立的 `wiki-slot-preview`、`wiki-slot-a`、`wiki-slot-b` 和 `wiki-gateway` 系统账户，按示例为槽位账户各自授权对应 `/var/lib/wiki-release/<slot>`，不互相授权；控制器能操作指定单元。安装受信任的工具到 `/opt/wiki-release`，Node 路径按实际部署替换。每个槽位各有一个权限为 0600 的 `/etc/wiki-release/<slot>.env`，包含独立的 `WIKI_UPLOAD_TOKEN`。仅向环回绑定；预览 PR 程序还应在专用 VM 或容器网络中运行，不能接触控制器私钥或正式管理入口。参考 systemd 单元是进程与文件权限基线，不等于强隔离。

将独立磁盘（推荐 SSD）挂到预览槽位目录，例如 `/var/lib/wiki-release/preview`，让 `data.publish` 和 `data.search` 都落在该盘。为预览单元设置对应的 systemd `RequiresMountsFor=`，避免启动时挂载缺失。用 `node ops/linux-slot.mjs /etc/wiki-release/linux-slots.json check-storage` 只读预检；`stage-preview` 也会在安装应用或签发就绪回执前执行。检查追溯 Linux sysfs 中的分区、LVM 和 RAID，用不同目录或分区并不能隔离同一块机械盘。无法确认本地块设备时会拒绝启动；虚拟化宿主物理盘与网络存储需要在基础设施层验证。尚在运行的旧生产实例不属于 A/B 槽位时，把它的 `WIKI_DATA_ROOT` 加到 `protectedDataRoots`。这个预检不修改挂载、数据或系统服务，不放宽上传时限、逐文件校验和原子切换。

Linux 适配器给预览安装候选应用，给生产非活动槽位复制已验收的数据、重验字节并启动。正式网关读取原子切换的 `active.json`，不对外转发管理接口；未就绪时不替换之前的 slot。已有 FRP/Nginx 继续做外层代理，[只读 Nginx 示例](ops/inteyvat-wiki.nginx.conf)的上游端口应指向实际网关监听端口。当前占用 4780/4781 的服务要在**另一次有批准的迁移**中切到新单元，首次正式切流前先用真实数据完成冒烟。不运行系统单元安装脚本，不替用户修改 DNS。生产允许通过保留的上一槽位回滚，不需要重新导出；本工具不自动清理旧快照，也不给已有服务做自动破坏性迁移。

## 手动联调与离线交付

正常发布使用上面的候选流程。以下命令只适用于隔离测试或人工交接，不产生预览回执、不满足正式晋升门禁。生成端先在 wiki-data 完成全量导出；`--wiki-data` 指向装好依赖的对应版本 checkout，供本地校验。

```sh
node bin/wiki-data-transfer.mjs pack --wiki-data DATA_CHECKOUT --data EXPORT --bundle NEW_BUNDLE
node bin/wiki-data-transfer.mjs upload --wiki-data DATA_CHECKOUT --data EXPORT --origin http://127.0.0.1:14781 --base none --apply
node bin/wiki-data-transfer.mjs upload-bundle --bundle BUNDLE --expected RELEASE_SHA256 --origin http://127.0.0.1:14781 --base none --apply
```

`pack` 不联网，不覆盖已有文件，输出的 releaseId 要和包通过可信渠道交付；离线接收端无需安装 wiki-data。两种上传方式都用同一协议，排除本地补图诊断清单，不接受缺图引用。已有数据时把 `--base none` 换成接收站点当前 releaseId；换站点或基线发生变化时先人工复核。令牌只从私有环境中的 `WIKI_UPLOAD_TOKEN` 读取。远程连接使用 HTTPS 或 `ssh -N -L 14781:127.0.0.1:4780 user@host` 回环隧道，不开放公网管理路由。

需要人工交接待调试的源码时可查看 `node ops/source/source_bundle.cjs --help` 所示的计划、打包和离线验证入口。它可包含未提交的更改，不能用来替代候选构建。

### Windows Sandbox

复制[输入锁模板](ops/sandbox/sandbox-lock.example.json)，固定源码提交、工具版本、校验和及实际客户端样本。AnimeStudio 同时写可读 `ProductVersion` 和 nightly 构建标识；客户端填写 `resources.version`，并把对应安装的原始 `config.ini` 和资源一起列入 `resources.files`。沙箱核验实际版本，记录在 `output/result.json` 的 `resourceVersions`。用 `node ops/sandbox/sandbox.cjs plan --lock LOCK` 检查后，再用同一脚本运行 `start --lock LOCK --runs RUNS`、`exec --run RUN`、`stop --run RUN`。宿主控制和 guest 启动脚本在这里，样本业务导出仍在 wiki-data；`smoke` 输出不完整，不用于发布。不要把宿主凭证映射到 guest。旧的独立 Linux 构建／启用脚本由候选构建和 [Linux 槽位](ops/)替代，站点 API／页面验收由 Wiki 的部署检查驱动。不会自动替换现有服务。

## 开发测试

完整候选同时含 15 种游戏文本语言；图片仍保存在共享的 `images/` 下。门禁要求每种语言都有各栏目的详情 API、搜索 API 和浏览器验收结果。部署主机需按全量包体积预留新旧快照与搜索索引的空间，不能以双语快照估算容量。

`npm test` 使用临时目录和回环 HTTP 测试签名/锁、上传帧、并发基线、回执丢失、落盘与索引匹配，以及沙箱宿主和源码交接。运行 `npm run check:upload:integration -- --wiki-data DATA_CHECKOUT --server-entry WIKI/.output/server/index.mjs` 可用生成的夹具对已构建 Wiki 做本机上传联调。GitHub 与 Linux 单元首轮联调需在组织中安装 App、设置密钥并填真实锁；本地测试通过不代表远程部署已生效。
