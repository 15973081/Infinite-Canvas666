# Agent Runtime

```mermaid
flowchart TD
  Chat[创作助手 / Agent] --> Context[画布索引、关联节点、空间模型]
  Context --> Brain[有输入绑定的 LLM 规划任务]
  Brain --> Tools[白名单函数与参数]
  Tools -->|只读| Obs[工具观测与对话]
  Tools -->|修改| Preview[预览、确认、重读输入]
  Preview --> Store[原生节点与连线 / 带 revision 保存]
  Store --> Gate[各节点报价 / 钱包 / 用户授权]
  Gate --> DAG[就绪队列，最多三个在途任务]
  DAG --> Receipt[保存原任务 ID 后提交]
  Receipt --> Worker[持久任务与供应商]
  Worker --> SSE[状态流、终态查询与结果交付]
  SSE --> DAG
  SSE --> Obs
  Obs --> Context
```

规划模型只接收本空间公开的模型选项。节点元数据用于规划，图片和视频的像素分析沿用对话模式的多模态输入。上下文引擎为所有节点建立 ID、类型、名称索引，对归属节点、选区、标记、已有分镜和一跳邻居补充详细字段。发往模型的单节点正文截取前 1600 字，媒体取最近八项；计划批准时比较本地相关输入，包含完整提示词和生成设置。

工具调用先做参数与图关系预检。预览保存在归属节点的 agentDraft；批准时重新采集输入，再调用原生建图函数。用户可以先搭主视觉和三个视频分支，然后在确认报价后执行。视频只等待自己的上游，分镜数从模型计划得出。客户端的批量画布变更最终由一次带 revision 的画布文档更新持久化；本地逐个创建对象和后续媒体任务属于不同的操作。未收到保存确认时停止提交。

## 部署与配置

使用项目现有 Python 环境、静态资源、PostgreSQL、成员认证和独立 Worker。更新静态目录与 Python 源码后，同步重载工作台及 Worker。项目本机托管环境使用 `.venv/Scripts/python .local/local-services.py status` 查看状态；维护窗口中按项目既有 stop/start 流程重载。成员实例需要有效画布编辑权，文本模型须支持标准 function calling，图像和视频模型需要空间授权、参数策略以及可计算的积分价格。

验证前端可运行 `node --test tests/shadoxai-creation.browser.cjs tests/shadoxai-batch-execution.browser.cjs`；浏览器测试依赖 Playwright 与 Chrome。后端使用 `.venv/Scripts/python tools/cloud_test.py -k test_cloud_llm_tasks` 在隔离测试库运行，供应商由测试替身响应。
