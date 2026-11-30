# Pixmax Agent 的可观察架构

Pixmax 将决策交给调用方，将读画布、验证模型、批量写图、提交生成和等待结果做成显式工具。证据来自提供的 Skill 压缩包；下文的 `cli` 指内层 `release/runtime.zip/app/pixmax/pixmax_cli.py`，`api` 指同目录的 `utils/pixmax_backend.py`。行号对应该附件版本。

## 组件与数据流

```mermaid
flowchart LR
  U[用户意图] --> A[调用 CLI 的 Agent]
  S[Skill 行为约定] --> A
  A --> R[读取画布与模型]
  R --> P[组合节点和依赖]
  P --> V[校验与操作预览]
  V --> B[带 revision 的画布批量写入]
  B --> C[核对写入回执]
  C --> G[按节点 ID 提交生成]
  G --> W[轮询任务并提取资产]
  W --> A
```

| 层 | 在附件中能直接观察到的职责 | 位置 |
|---|---|---|
| 调用方规则 | 区分搭建节点和请求生成；检查模型、上游素材、团队上下文；按任务需要使用专门工作流 | `SKILL.md:56–128,129–244,257–315` |
| 命令与适配 | Click 命令接收结构化参数，读取文件和 session，通过 HTTP 客户端访问画布与任务端点 | `cli:333,3404,4195,4471,6827`；`api:434,480,501,528,537` |
| 上下文 | 压缩文件树、节点、视频阶段和资产；将当前画布版本与节点集合放入写入上下文 | `pixmax/core/workspace.py:11,42,50,80,131`；`cli:1969` |
| 数据表示 | 解析 metadata，提取节点数据、位置、尺寸；patch 前检查数据键。分组拥有相对位置，与世界坐标之间需要换算 | `pixmax/core/metadata.py:62–158`；`pixmax/core/geometry.py:47–121` |
| 模型与连线 | 先按节点类型找模型，再初始化参数并验证枚举、范围、条件、媒体输入约束。上游 UUID 需要唯一，直接依赖图需要合法 | `pixmax/core/params.py:191,211,310,418,701,759,834`；`pixmax/core/graph.py:8,33`；`cli:1363` |
| 操作状态 | session 保存选中的上下文和可复用工作流；写本地 JSON 取得锁。它与服务端画布 revision 分工不同 | `pixmax/core/session.py:12,33,45,70`；`cli:5202,5257,5336` |
| 安装与更新 | 外层有启动器和清单，实际业务命令在内层运行包。启动器和更新校验属于发行机制 | `OVERVIEW.md:121`；`pixmax/update/install.py:237,313`；`pixmax/update/launcher.py:294` |

## 从请求到结果

1. **读取**。从当前账户、团队及文件定位画布，查询节点、资源与模型。摘要适合初次决策，具体修改仍需当前节点详情。见 `SKILL.md:56`、`references/generation-node-protocol-v1.md:150–336`、`cli:1969`。
2. **规划**。通用命令接受节点和上游；专用 image-to-video、script-to-video 工作流显式规定阶段。保存的工作流定义可在执行时覆盖选项。自然语言如何选中某条命令属于调用方决策。见 `cli:5274,5336,5460,5716`。
3. **校验与写图**。生成节点包装函数先执行参数与上游检查，再创建节点。批量修改收集 create/update/delete，带 revision，检查回执中的 ID。修订冲突与重复提交锁走有上限的退避；重新读取时比较被修改目标，强制覆盖需要显式选择。见 `cli:1363,1992–2015,2096–2197,2280`。
4. **提交生成**。以已经写入的节点 UUID 调生成接口，检查生成回执。单独使用写节点命令即可结束在搭图阶段。见 `cli:2083,2254,2280`、`api:501,537`。
5. **等待与恢复**。轮询按请求的节点集合判定，缺节点或缺状态为 PENDING，出现失败状态为 FAILED，全体成功为 COMPLETE，其余为 RUNNING。超时由等待者处理，原始任务仍需查询；查询和取消有独立命令。见 `cli:1669–1740,6827,6865`。素材合规检查还有独立轮询，见 `cli:1619–1638`。

### 两种实际编排粒度

image-to-video 在未指定运行时返回计划；执行时等待首图，检查 resultAssets 是否包含真实资产，再用该资产构造视频输入。script-to-video 从脚本行导出提示词，一次批量创建并提交分镜图，按节点 UUID 建立分镜到输出资产的映射，然后重新校验视频输入并提交第二批。第二批等待取决于调用选项。前者的判断点见 `cli:5597,5633–5661`，后者见 `cli:5753–5769,5876,5907–5909,5925–5962,5970–5984`。这里可观察到的是具体的阶段条件；本项目允许任意分支数并在单条依赖就绪时调度。

## 迁移决策与证据边界

本项目采用版本化保存、两阶段回执、依赖检查和异步观测。身份沿用本项目成员会话，模型来自工作区授权；分组使用本项目的绝对坐标，任务结果由现有绑定协议归入节点。Pixmax 本地 token、CLI 更新器、私有端点和分组坐标约定无需进入成员网页。参见 `PIXMAX.md:25–53,77–131` 与本目录系统审计。

附件能证明上述外部协议和参考工作流，无法说明 Pixmax 在线产品使用哪种内部规划模型、隐藏提示词、推理过程、服务端队列实现或跨服务事务。图中的“调用方 Agent”是根据工具组合方式绘出的架构角色。

## 运行包命令清单

下表直接取自运行包 Click 命令注册。方法位置可用于核对参数、预览与提交行为；完整参数说明位于 `references/commands.md:164–1452`。

| 模块 / 命令组 | 实际子命令（定义行） |
|---|---|
| pixmax_cli / update_commands | status (2375), retry (2381), repair (2387) |
| pixmax_cli / config_commands | show (2404), set (2424), init (2436) |
| pixmax_cli / cli | doctor (2450), raw (7011), repl (7023) |
| pixmax_cli / capabilities | matrix (2612), probe (2623) |
| pixmax_cli / auth | whoami (2666), credit (2703), status (2711), logout (2756) |
| pixmax_cli / auth_login | token (2826), status (2865), web (2898) |
| pixmax_cli / auth_profile | save (3042), list (3076), use (3092), delete (3117) |
| pixmax_cli / session | status (3132), clear (3139) |
| pixmax_cli / project | use (3155), info (3179), list (3194), save (3229), delete (3258), files (3275) |
| pixmax_cli / project_file | create (3299), rename (3327), move (3345), delete (3373) |
| pixmax_cli / canvas | get (3393), summary (3404), nodes (3432), model-config (3459), export (3818), batch (3835) |
| pixmax_cli / canvas_node | create (3476), update (3491), delete (3507), restore (3524) |
| pixmax_cli / canvas_group | create (3547), list (3586), show (3598), rename (3612), attach (3642), detach (3680), ungroup (3714), delete (3738), run (3774) |
| pixmax_cli / model | get (3853), explain (3871), search (3884) |
| pixmax_cli / node | get (3912), update (3946), list (4160), create (4195), run (4325), delete (4368), batch (4471) |
| pixmax_cli / image | generate (4555), edit (4661) |
| pixmax_cli / video | image-to-video (4791), text-to-video (4940), generate-final (5057) |
| pixmax_cli / workflow | save (5202), list (5232), show (5257), delete (5268), run (5336), image-to-video (5460), script-to-video (5716) |
| pixmax_cli / script | create (6019), rows (6101), set-rows (6116), storyboard (6156) |
| pixmax_cli / storyboard | config (6255), create (6282) |
| pixmax_cli / group | bind (6406), list (6420), use (6430), unuse (6439), delete (6449), run (6462) |
| pixmax_cli / assets | list (6485), links (6494), download (6505), upload (6538), check (6734), oss-authorize (6744), oss-check (6754), compliance-check (6769) |
| pixmax_cli / tasks | list (6803), progress (6815), wait (6827), detail (6839), history (6851), cancel (6865), submit-batch (6886), quick-list (6926), quick-submit (6939), template-submit (6954) |
| pixmax_cli / templates | list (6973), get (6983), categories (6991), storyboard-config (6999) |
| enterprise_cli / team | list (644), current (669), use (695), info (754), stats (767), create (778), update (797), delete (832) |
| enterprise_cli / team_quota | get (859), set (905), reset (933) |
| enterprise_cli / team_member | list (962), add (999), set-role (1044), remove (1100), managers (1126), candidates (1142) |
| enterprise_cli / member | list (1188), info (1221), create (1249), update (1311), reset-password (1410), personal-project (1440), assign-roles (1485), command (1345) |
| enterprise_cli / member_quota | list (1559), set (1571), reset (1601) |
| enterprise_cli / role | list (1645), options (1673), create (1692), update (1717), delete (1779), command (1749) |
| enterprise_cli / role_permissions | get (1804), set (1902), add (1923), remove (1947) |
| enterprise_cli / project_member | list (2000), my-role (2010), add (2029), set-role (2062), remove (2098), candidates (2129) |
| enterprise_cli / auth | context (487), permissions (564), can (589) |
