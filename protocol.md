# 采集和计划格式

LSC1 的所有多字节字段为小端。头长 40 字节，顺序为标记 LSC1、u16 版本 1、u16 头长、20 字节 GNU 构建 ID、u32 名义频率 Hz、u32 记录数、u32 保留零位。最多 75000 条记录，每条固定 40 字节。

| 偏移 | 字段 |
| --- | --- |
| 0 | u32 原始采集序号，自 1 连续增长 |
| 4 | u8 采集来源，1 传感器，2 台架程序 |
| 5 | u8 类型，1 sync、2 request、3 level、4 drive、5 settle、6 finish、7 loss |
| 6 | u16 试验线，1 至 32 |
| 8 | u64 来源本地时钟，按来源严格递增 |
| 16 | u64 执行函数的 PIE 相对地址 |
| 24 | u32 周期号 |
| 28 | i32 载荷，水位单位 mm，结束 0 完成或 1 取消 |
| 32 | u64 实验时钟读数，单位 ns，仅用于 sync |

校时记录其余业务字段为零。loss 为采集方声明的损失时点，载荷是正的丢失条数，线别和周期为零。不能校正的 loss 会保守影响所有候选周期。执行反馈需有 PIE 相对地址，其他记录该地址为零。文本采集为八列，用一个空格分开，依次为来源编号、类型名、线别、周期、本地时钟、相对地址、载荷和实验时钟。各数值以十进制写入，保留原记录顺序。

计划 JSON 版本为 1。用 campaign 标识试验，tickHz 给出频率，maxDriftPpm 和 maxAnchorSpanNs 约束校时，maxPhaseDeltaNs 和 maxLevelDeltaMm 给出两次运行的比较容差。纳秒预算用非负十进制字符串。cycles 中每项包括 lane、cycle、setpointMm 和方向 rise 或 fall。feedback 对应 drive、settle、finish，列出合法的执行符号名。envelope 规定各次绝对验收范围，driveNs、settleNs、finishNs 自请求起计，sampleGapNs 是整个周期允许的最大水位采样间隔，settleErrorMm 是稳定时采样相对目标的绝对误差上限。

比较按计划登记的线别和周期配对。在同一报告中，比较先查执行阶段，再基于稳定阶段之前的最近一个水位样本核对读数。证据不足与样本不达标分别表示。某一线处于不可判断的状态时，其他完整周期的结论仍会保留。

## 采集换代凭据

传感器卡（或任一采集来源）可能在一条在途试验未结束时重启：新代际从较小的本地计数重新开始，旧卡缓冲区的最后几条记录可能迟到。LSC1 帧本身不携带代际字段，因此台架日志交接渠道另外给出一份 UTF-8 JSON 的**采集换代凭据**（凭据版本 1，种类标记 `lockscope-handover-credential`），与具体采集字节按 SHA-256 绑定。没有凭据的普通 LSC1 仍走原有严格复验：同一来源按入账顺序的本地时钟必须严格递增，逆行照旧以 `capture-clock-regression` 拒收。

凭据顶层字段恰好为 `kind`、`version`、`campaign`、`captureDigest`、`handovers`：`kind` 固定为上述标记，`version` 为 1，`campaign` 与计划代号一致，`captureDigest` 是所伴随 LSC1 文件的小写 64 位 SHA-256。`handovers` 为 1 至 512 条交接边，每条边字段恰好为 `id`、`source`、`lane`、`cycle`、`old`、`next`：`id` 是标识符；`source` 为 `sensor` 或 `firmware`，指出换代发生在哪一路记录来源；`lane`（1 至 32）与 `cycle`（1 至 0xffffffff）声明新旧观测共同所属的那次在途试验。

`old` 与 `next` 是代际描述，字段恰好为 `card`、`generation`、`ranges`、`seqs`：`card` 是采集卡身份（同一物理卡重启时两代可相同，换卡时不同），`generation` 是代际标识；`seqs` 列出归属该代的 LSC1 原始采集序号（即帧偏移 0 的序号，等于文件内位置），`ranges` 是 `[起点序号, 终点序号]` 闭区间数组（至多 256 段，端点 1 至 75000），二者并集即该代拥有的全部帧，至少声明一项。旧代迟到的帧直接列入 `old` 的 `seqs`/`ranges`，按旧代解释；两代出现相同本地计数互不影响——记录身份始终是全局序号，系统不按计数或时钟去重。

凭据关系由 Lockscope 逐条核验：摘要与采集不符、代号与计划不符、序号不存在或来源不符、同一序号被两个 `card#generation` 同时认领（重叠）、同代内本地时钟重复、某一代没有携带所声明线别/周期的业务记录（缺少交接桥接）、声明周期不在计划中、或该来源存在未归属帧，都会使该边成为 `conflict` 并给出阻断码（`handover-capture-mismatch`、`handover-campaign-mismatch`、`handover-unknown-seq`、`handover-seq-source-mismatch`、`generation-overlap`、`generation-clock-conflict`、`handover-bridge-missing`、`handover-cycle-not-planned`、`handover-records-unassigned`）。只有无阻断的边为 `confirmed`：该周期跨代合并全部观测，正常承接重启前已经取得的 request/drive/settle/finish 阶段与水位样本。边被阻断或根本没有可用凭据时，被跨越的在途周期进入新状态 `handover-pending`（待核），周期问题记为 `handover-conflict`（关系矛盾）或 `handover-unconfirmed`（无法确认，含无凭据时按计数逆行推断出的边界）；该周期的比较结论为 `inconclusive`、验收为 `insufficient-evidence`，同一报告中其他完整线别/周期仍给出 `equivalent`/`different` 结论。

校时按代际隔离：每个代际只用自己成员中的 sync 锚点，锚点按本地 tick 排序后相邻配对，沿用漂移与最大跨度校验和分段线性投影；记录只可能被本代段解释，不向外推、不借用另一代的校时记录。若本代锚点不能围住记录，记 `unbracketed`；防御性跨代核验失败记 `cross-generation-calibration`。`explain` 对受影响观测返回 `trace`：`position` 给出原始序号、固定帧偏移 `40 + (seq - 1) * 40` 与采集摘要；`card` 给出来源、采集卡身份与代际；`calibration.anchors` 列出实际适用的校时锚点（序号、tick、实验时钟 ns、卡与代际）及 `sameGeneration` 判定。`window` 事件与锚点同样携带代际字段，`summary` 的 `byCycle` 可能出现 `handover-pending`，并附 `handovers` 核验视图。即使换代后的判定恰好与完整录制一致，只要追查链指向另一代校时记录，该解释即不成立。

CLI 的 `compare` 在原六位置参数后接受可选的第七、第八位置参数（依次为基准侧、候选侧换代凭据路径），也接受 `--baseline-handover <凭据>` 与 `--candidate-handover <凭据>`（含 `--base-handover`、`--cand-handover` 等别名）。新增 `handover <换代凭据.json> <采集.ltx> [计划.json]` 命令，只做辨认与核验并输出代际归属和阻断项。档案 LPR1 在原六段（计划、两侧采集、两侧 ELF、报告）之后增加两个可零长度的可选段 `baselineHandover`、`candidateHandover`，段数为 8、头版本字段仍为 1；段数为 6 的冻结旧档案仍可被 `manifest`/`verify` 解析。无第三方依赖，`npm run acceptance:handover` 运行确认承接、矛盾待核、无凭据推断三个端到端场景。
