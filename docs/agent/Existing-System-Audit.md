# 成员画布能力审计

| 能力 | 实现位置 | 对 Agent 的处理 |
|---|---|---|
| 读取和保存画布 | `app/services/canvas.py:34,186`、`app/storage/canvases.py:103` | 从已打开的成员画布读取。服务端更新包含 workspace、canvas ID 和 revision，旧版本返回冲突 |
| 节点创建、删除 | `static/js/canvas/smart/smart-document.js` 的 createNode、createPromptNode、deleteSmartNodes | 创建通过原生方法进入撤销与保存流程；已批准的删除计划复用 deleteSmartNodes |
| 连接、分组、布局 | 同文件 connectInputNode；`static/js/shadoxai-canvas-frames.js` 的 create | 连接同时维护 inputNodeIds 和 connections。分组使用 frameId，节点保存绝对坐标 |
| 模型目录、参数 | `app/services/provider_control.py:215`、`app/services/tenants.py:309`、`app/services/model_commercial.py:115`；前端 shadoxai-generation-parameters.js 的 validateInputs | 工作区和企业授权一起决定可用模型。规划器读取公开模型与策略；提交前复用原有流程 |
| 媒体和文本生成 | `app/routers/canvas.py` 的 create_canvas_image_task、create_canvas_video_task、create_canvas_llm_task；`app/services/canvas_audio_tasks.py` | Agent 规划调用文本任务，自动调度图和视频；原有音频生成保留原入口 |
| 认证和编辑权 | `app/services/member_gateway.py:258`、`app/services/canvas_leases.py`、`static/js/member-canvas-edit.js` | HTTP 操作按成员、空间和权限预检，写入还需要有效编辑租约 |
| 异步队列和恢复 | `app/storage/tasks.py:63,215`、`app/services/canvas_llm_tasks.py` 的 run_task；`static/js/canvas-task-bindings.js` 的 prepare、remember、apply | 持久任务回执与输入绑定；查询中断保留原任务 |
| 生成结果交付 | `static/js/canvas/smart/smart-execution.js` 的 commitSmartStudioTaskResult；`app/services/canvas_task_results.py` | 任务成功后还需要校验记录、合并交付和保存结果 |
| 工作流、实时事件 | `static/js/shadoxai-batch-execution.js` 的 preview、submit、observe；`static/js/shadoxai-dag-runner.js` 的 graph、progress、run | 组批预览与提交独立；Agent 在其上处理依赖层级和 SSE |
| 前端状态 | `static/js/shadoxai-creation.js` 的 openShadoxAIAssistant | 面板状态随组件销毁；归属节点上的对话、计划草稿和工具观测随画布保存 |
