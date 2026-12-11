# 工具接口

规划入口是成员画布 LLM 任务，`agent_plan=true`。函数名、JSON 参数、必填字段和类型的注册源为 `app/services/canvas_agent.py::tools`。模型返回一组 `{tool,args}`；CanvasAgentContext.steps 形成可展示的操作步骤，CanvasAgentTools.apply 校验后映射到原生操作。成功观测保存在 `agentObservations`；原模型任务保存完整工具调用。下一轮规划同时接收对话和观测。

| 工具 | 输出字段或结果 | 执行权限 |
|---|---|---|
| get_canvas | canvas_id、revision、workspace_id、节点索引 | 当前画布读取 |
| get_node_detail / inspect_node_result | 节点元数据、位置、资产、原任务 ID | 当前画布读取 |
| list_models | 本工作区授权模型、默认值、策略数组 | 空间模型读取 |
| get_model_schema | provider_id、kind、model、policy | 校验模型归属后读取；模型完整输入约束还由生成表单校验 |
| inspect_workflow | 分镜节点和边 | 当前分镜读取 |
| create_node | temp_id、node_id、position | 编辑租约、计划批准 |
| update_node | node_id、updated_fields | 本分镜节点、确认覆盖 |
| move_node | node_id、position | 本分镜节点、计划批准 |
| connect_nodes | edge_id、status | 输入端口与依赖图校验、计划批准 |
| batch_run_subgraph | batch_id、estimated_credits、queue_order | 计划范围、服务端报价、用户执行授权 |

媒体上传和素材文件删除沿用素材库的直接交互；模型可以读取节点附带的资产，但无法替用户选择本地文件。delete_node 仅能删除本分镜节点，disconnect_nodes 仅能移除本分镜的输入连线。侧栏列出具体目标，须显式确认；删除与断线的批准不会触发自动扣费。工作流的暂停、取消后续提交、重新报价与继续执行由用户控件触发。已经受理的供应商任务继续通过原 ID 查询。错误随画布任务响应、侧栏状态和失败节点分层呈现；未确认的网络响应保留任务 ID，禁止直接重试生成。

机器可读输入和观测输出见 [tool-registry.json](tool-registry.json)。list_assets 仅列出当前画布引用；get_asset_metadata 按节点 ID 与媒体下标读取；get_generation_result 返回节点状态、已交付媒体和错误。参数由服务端 Pydantic 注册表严格验证，Unknown 字段或类型不符会阻止工具调用进入画布；画布端还会验证节点存在、端口关系及模型可用性。

同一目标最多进行八轮工具规划。下一轮请求先发送用户目标，再按执行顺序发送 assistant.tool_calls 与对应 role=tool 消息。tool_call_id 沿用供应商返回的 ID。侧栏以折叠轨迹保存经过裁剪的参数与观测，文本气泡保留用户输入和模型的自然语言回复。写入计划需要批准，生成任务单独报价。
