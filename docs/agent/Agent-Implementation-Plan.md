# 实施与验收

1. **观察画布**。以原生节点、连线、空间模型目录组成规划上下文；用完整索引发现节点，详细内容优先覆盖用户选区和相关分镜。
2. **生成计划**。已有持久 LLM 接口接收白名单工具；建图前存储计划与绑定，先预检，再按用户决定应用。保留普通对话入口。
3. **媒体执行**。复用服务器报价、余额与原任务交付；为每次媒体提交先保存任务编号，图和视频基于实际产物解开依赖。
4. **隔离验收**。浏览器使用替身供应商测试建图、拒绝陈旧输入、失败隔离和首帧透传；后端在一次性 schema 中测试授权、持久文本任务和工具解析。

当前边界包括浏览器关闭后的手动续跑、逐任务冻结积分，以及模型供应商自身能否正确生成工具参数。生产验证应优先核对企业空间的模型授权与价格，付费出片由成员显式启动。
## 验收路径与文件

| 范围 | 修改文件 | 验收行为 |
|---|---|---|
| 工具注册与供应商回包 | `app/services/canvas_agent.py`、`app/routers/canvas.py` | 函数参数类型、白名单、模型调用、用量与持久结果 |
| 规划上下文、变更与批准 | `static/js/shadoxai-agent-context.js`、`static/js/shadoxai-agent-tools.js`、`static/js/shadoxai-creation.js`、`static/smart-canvas.html` | 画布索引、模型目录、计划预览、批准、取消、编辑后重读、刷新恢复 |
| 原生画布 | `static/js/canvas/smart/smart-document.js`、`static/js/canvas/smart/smart-workspace.js` | 复用删除、单次撤销与运行节点高亮 |
| 调度与结果 | `static/js/shadoxai-dag-runner.js`、`static/js/shadoxai-batch-execution.js` | 一个主视觉关联三个视频、独立泳道失败、首帧 URL 透传、查原任务恢复 |
| 回归测试 | `tests/shadoxai-creation.browser.cjs`、`tests/shadoxai-batch-execution.browser.cjs`、`tests/test_canvas_agent_protocol.py、tests/test_cloud_llm_tasks.py` | 浏览器运行原生前端；数据库使用隔离 schema；供应商由替身响应 |
| 研究与接口 | 本目录内七份 Markdown 文档及 `tool-registry.json` | Pixmax 内外包代码位置、现状矩阵、运行时架构、输入与输出契约、权限与部署 |
