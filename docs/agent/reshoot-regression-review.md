# 片段重拍扩展回归：17 项失败归因与处置

对照基线为 `5fe3a794`。在独立 Git 工作树中运行原来的 17 个用例，16 项复现失败，1 项通过。未发现可复现的 A 类新回归。原始运行的完整异常与断言差异见 [17 项原始堆栈](reshoot-regression-stacks.txt)。

重拍弹窗和普通生成表单同时编辑同一节点。在主体引用用例中，弹窗先把主体标签写入 `segmentReshoot.prompt`，随后普通表单的 `flush()` 把旧空值写回。重拍交付用例在任务提交前就因提示词变化退出，视频请求数为 0。修复后，弹窗打开期间由弹窗维护提示词；普通表单暂停读写，关闭后再同步节点。素材和镜头参数继续沿用原有序列化、引用校验和交付流程。

| 编号 | 原始用例名 | 归因 | 根因或失败位置 | 当前状态 |
| --- | --- | --- | --- | --- |
| 1 | subject native cards insert one real chip with four hidden inputs and submit typed resources | B 类 | 主体标签在重新打开时被清空，四个隐藏输入的提交未能执行。 | 通过 |
| 2 | subject labels survive ordinary composer capture copying and reopening the native prompt | B 类 | 主体标签在复制与重开前丢失。 | 通过 |
| 3 | subject token removal prunes its hidden resources and keeps unrelated manual references | B 类 | 准备移除标签时，普通表单已覆盖了标签。 | 通过 |
| 4 | subject catalog changes refresh canonical names and text before task creation | B 类 | 目录刷新前已丢失主体标签。 | 通过 |
| 5 | subject changes during crop block submission and a retry reuses all three prepared files | B 类 | 裁剪期间的主体变化检查未能开始，初始化时标签已丢失。 | 通过 |
| 6 | subject deleted or moved to another owner scope cannot upload or create a task | B 类 | 删除或变更归属的校验未能开始，初始化时标签已丢失。 | 通过 |
| 7 | subject batch preview refreshes the catalog and rejects changes during the review window | B 类 | 审批窗口的目录校验未能开始，初始化时标签已丢失。 | 通过 |
| 8 | subject expired reference chip is marked invalid after a failed catalog check | B 类 | 失效标记未能展示，初始化时标签已丢失。 | 通过 |
| 9 | subject input integrity rejects blocked and explicit reselection repairs it | B 类 | 受阻输入的校验未能开始，初始化时标签已丢失。 | 通过 |
| 10 | subject input integrity rejects extra-media and explicit reselection repairs it | B 类 | 额外媒体的校验未能开始，初始化时标签已丢失。 | 通过 |
| 11 | prepared reshoot submits one bound edit task with the cropped source and saves the playable result | B 类 | 后台表单清空提示词，裁剪前后输入不一致，任务在提交前被拦截。 | 通过 |
| 12 | late segment preparation cannot write after lease | 未复现 | 原运行捕获两条脚本解析异常。基线、修复前当前工作区均通过，缺少脚本位置与可重复触发条件。 | 复测通过，保留原断言 |
| 13 | connected image audio and text references reach direct and batch payloads with the crop as video one | B 类 | 保存时旧表单覆盖图片、音频和文本引用，持久化提示词为空。 | 通过 |
| 14 | asset picker creates a hidden input that is saved, referenced and carried through standalone copies | B 类 | 保存时引用标签被旧值覆盖，独立复制后的引用断言失败。 | 通过 |
| 15 | group references serialize individual native mention resources without leaking resource IDs into the request | B 类 | 保存后分组素材的成员标签丢失。 | 通过 |
| 16 | composer text edits preserve native image and text mentions after reopening the reshoot dialog | B 类 | 测试向隐藏的提示词投影直接追加文本，绕过用户实际使用的编辑器。改用可见输入框追加文字，保留重开、正文和两类引用断言。 | 通过 |
| 17 | native camera selectors load local artwork and expand saved hash chips into the actual request | B 类 | 重拍窗口显示两个镜头参数标签，保存时旧提示词覆盖了标签。 | 通过 |

## 回归结果

| 套件 | 通过 / 总数 | 覆盖范围 |
| --- | ---: | --- |
| 定向回归 | 79 / 79 | 创作助手、批次执行与分镜框 |
| 扩展回归 | 128 / 128 | 原有 127 项及后续加入的连续两轮重复连线熔断用例 |
| 普通原生提示词表单 | 23 / 23 | 普通生成窗口的输入、引用、恢复与任务提交 |

三组分别运行，套件之间存在重叠。任务与媒体服务使用本地测试响应。
