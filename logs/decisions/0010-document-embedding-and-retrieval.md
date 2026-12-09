# 0010 Markdown 向量索引与精确语义检索

状态 `Accepted`

## 背景

Task 8 已建立事务 Outbox、任务执行租约和原子发布回调。Task 9 需要将 Markdown 索引到现有 PostgreSQL，同时沿用文档归属、内容版本和软删除规则。

## 决策

- 使用硅基流动的 `BAAI/bge-m3`。数据库采用 `vector(1024)`，模型标识为 `siliconflow:BAAI/bge-m3`。同一接口承载批量索引和单条查询向量化。 [SiliconFlow Embedding API](https://docs.siliconflow.cn/docs/api/embeddings-post)
- 优先按标题、段落与代码块组织内容。目标 800 Unicode 码点，最大 1000，超长块最多重叠 100。分块数、标题路径长度与总输入量设确定上限。
- Worker 在发布事务外计算完整向量。事务复核归属、文档版本及租约后，替换分块并同步结算文档与任务状态。按当前文档版本和模型精确检索，以余弦距离和分块 UUID 排序。 [pgvector 查询](https://github.com/pgvector/pgvector#querying)

## 影响

- 文档分块引用不可变的 Markdown 版本，旧版本在保存后立即退出检索。索引成功后清理旧分块，Markdown 历史版本继续保留。
- 模型切换前需明确维度、距离与重建顺序，并重新生成向量。使用模型标识限定检索向量空间。
- 首版使用普通 B-tree 唯一索引。保留真实数据规模下的性能测量，用于后续判断是否需要近似索引。
- 2026-12-07 完成真实模型、开发库迁移、隔离索引和浏览器人工验收。开发业务队列已获单独授权并启用。 [最终交付记录](../daily/2026-12-07.md#task-9-最终交付)
- 2026-12-09 Task 12.3 Phase 4 使用默认 Worker 处理链、真实模型和隔离队列完成索引发布与语义搜索。已核验 `indexedVersion` 等于当前内容版本，分块为 1024 维，语义检索命中本轮已发布分块。 [Phase 4 记录](../daily/2026-12-09.md#task-123-phase-4-真实模型索引闭环验收)
