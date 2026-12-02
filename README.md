# 跨仪器轮廓量值的交叠对照与放行

合成台阶片无医疗用途。古旧探头 avg 两槽一组，新探头 raw 独立上报。block 给出中央和边缘各自的可传递界。mark 是公共尺规的设备读入版本，重复 mark 的偏差共享。profile 报告不是仓库收件。区间均闭合，物理时间窗口半开。 每槽终验要求对测量误差可能值全域成立。E v2 的独立误差界为 [-1,1]。F2 的反装颠倒槽编号。

资料目录 inputs 包含 case.json。资料入口只检查文件和 JSON 外层格式。

## 本地运行

使用 Node.js 22 和 npm 安装锁定环境、检查资料并运行测试。

```sh
npm ci --ignore-scripts --no-audit --no-fund
node inspect-inputs.mjs
npm test
```

可向检查入口传入另一个资料目录。输出包含相对文件名及字节数，错误会附上文件名。

---

# 实现：本地光学标块、两种仪器接入与交付核验

全部使用 `inputs/case.json` 中的合成工业试件，零运行时依赖，Node.js 22 原生 ESM。

## 一键核验

```sh
npm test                 # 37 项规则/工作流/CLI/HTTP 测试
npm run demo             # 中文 canonical 场景演练（33 条断言全过）
npm run verify           # 同上，输出结构化 JSON
node cli.mjs demo --json # 结构化演练结果（含每个分支的完整判定）
```

`npm run demo` 会依次证明：中央 S/R 对照一致但只到均值层；F1 边缘的 avg 平滑值
不能恢复单槽（`[10,10]` 与 `[7,13]` 同均值 10，对逐槽 `[9,11]` 结论相反）；
v1 边缘更正只在半开窗 `[4,5)` 内对 t=4 报告适用；F2 反装映射后 `[7,13]→槽0=13/槽1=7`
并在 ±1 全域下压 `[6,14]` 边界合格；控制扫描 `scan F1 precise @13` 在复测未入台账时
不可收取；发起 E 复测（唯一容量 1 窗口）→ 实办回放 `rereadF1=[10,10]` →
全域 `[9,11]⊆[9,11]` 合格 → 签发 → 仓库可收；候选交付在待复验时被禁止签发/出库；
出库后再改送被拒，追溯与缺口审计能定位已出 F1、仍可换去向的 F2 以及 H17 原放行证据。

## 领域语义（与 case.json 一一对应）

- **槽位几何**：标块 edge = 槽 `[0,1]`（认证包络 `[7,13]`，`shared:false`），
  mid = 槽 `[2,3]`（认证包络 `[9,11]`，`shared:true`）。
- **两种仪器**：`S` 为 `avg` 模式，两槽一组只报一个平滑组值；`R`、`E` 为 `raw`，
  每槽独立上报。适配器 `src/instruments.mjs` 优先回放 `case.reports` 与
  `controls.rereadF1` 脚本，未命中时用确定性合成试件生成读数；`task-run --values`
  可由值班台显式录入。
- **装夹方向**：`normal` 按区域槽序映射；`reversed` 把扫描序反转回 canonical 槽号
  （F2 报告 `[7,13]` → 槽0=13、槽1=7）。所有对照/核验都在映射后进行。
- **区间约定**：公差、认证界、误差界、尺规跨度均为**闭区间**，边界相等算合格；
  物理时间窗（`windows.span`、`lateCorrection.effective`）为**半开 `[start,end)`**。
- **误差全域终验**：每槽终验要求“读数 + 误差可能域”的整个真值区间落在规格内
  （`coversAll`，闭区间）。E(v2) 单槽独立误差界 `[-1,1]`：读数 10 → 可能真值
  `[9,11]` 恰好等于精密订单 `each:[9,11]`，故脚本复测在全域规则下合格。
  mark 的 `commonError` 是同一尺规读入版本的**共享偏差**：同 mark 两份报告做差值
  对照时相关抵消；v1↔v2 是同一尺规的不同更正版本，偏差不共享、按独立合成。
- **更正适用**：更正按 `mark + zone + 采集时间` 匹配。`CORR-LATE-V1-EDGE`
  （v1/edge/`[4,5)`）只覆盖 RPT-003（F1 S edge @4）；后来启用 v2/E 不追溯改变
  旧记录的粒度，旧批次的逐槽复验只能来自对同一工件 F1 实际执行的 E 复测。
- **证据绑定**：每份报告严格绑定一个 `unit`；F2 的 E 报告永远不能用于 F1 的资格；
  评估订单时按工件过滤报告，跨单位对照直接判 `UNIT_MISMATCH`。
- **窗口约束**：`windows` 描述本项目**额外新开的装夹窗口**（E，`[11,13)`，
  `fits:[F1,F2]`，`capacity:1`）。每条 workflow 任务占用一个分配名额，第二个
  工件任务得到 `WINDOW_CAPACITY`；`case.reports` 是已录交付记录，不占本次额外
  窗口名额，但审计会提示同时段历史 E 记录及其单位归属。
- **状态机**：测量任务 `requested → done`；交付 `formal/RELEASED`（签发）或
  `candidate/PENDING_REVERIFICATION`（依赖任务的候选）；改送把旧交付置
  `SUPERSEDED` 并保留证据；扫码出库产生 `SHIPPED` 实物记录，此后拒绝一切改送。

## 值班员 / 仓库命令（默认 JSON，`--human` 出中文报告）

台账默认写入仓库内 `.optics/ledger.json`（已 gitignore），可用 `--state <path>`
与 `--data <case.json>` 重定向；每个命令是一次独立进程，状态持久化、事件可 as-of 查询。

```sh
# 资料与设备
node cli.mjs case
node cli.mjs instruments
node cli.mjs corrections
node cli.mjs windows
node cli.mjs reports [--unit F1]

# 分析与资格（只读）
node cli.mjs compare F1 edge            # 区域覆盖审计 + 报告两两对照 + 缺段
node cli.mjs compare-reports RPT-001 RPT-002
node cli.mjs qualify F1 precise 13      # 全域误差资格明细
node cli.mjs scan F1 precise 13          # 仓库扫描：能否收取（对应 controls.wareScan）
node cli.mjs gaps                       # 全部 单位×区域 对照缺段
node cli.mjs review 13                  # 出库后缺段复核：已出/可换/原证据
node cli.mjs board                      # 调度看板

# 值班工作流
node cli.mjs task-create --unit F1 --device E --zone edge --order precise \
  --orientation normal --at 12 --operator 林
node cli.mjs task-run TASK-001          # 实办复测（回放 controls.rereadF1）
node cli.mjs sign --unit F1 --order precise --at 13 --operator 林
node cli.mjs candidate --unit F1 --order precise --task TASK-001 --at 13
node cli.mjs reroute --unit F1 --from old --to precise --at 13
node cli.mjs outbound --unit F1 --order old --at 13 --scanner gun-1
node cli.mjs trace F1
node cli.mjs serve --port 8787          # 本地 HTTP API
```

典型决策弧（与 `npm run demo` 一致）：

1. 初始台账中 F1 已有 H17 对 `old`（组均值 `[9,11]`）的正式放行（t=7）与 t=13
   出库意向；仓库扫 `F1/old@13` → 可收取。
2. 精密客户 `precise` 要求槽 0/1 逐槽 `[9,11]`（截止 14）。种子证据只有 S 的
   edge 平滑值 10，`scan F1 precise 13` → `NOT_RECEIVABLE`。
3. 值班员在唯一 E 窗口发起 F1 edge 复测（t=12）；此时扫描为
   `CANDIDATE_PENDING`，可登记**候选交付**，但签发与出库均被闸门拒绝。
4. 实办复测得到 `[10,10]`（normal/v2），每槽可能真值 `[9,11]` 全域合格；
   签发 `DEL-001` 后扫描 → `RECEIVABLE_FORMAL`。
5. 业务二选一：**保住旧去向**则对 H17 执行 `outbound F1 old`，随后 `review`
   定位 F1 已出、边缘对照缺段及 H17 证据（RPT-001/002/003），F2 仍在厂可换；
   **改送精密**则 `reroute old→precise`（H17 置 SUPERSEDED、证据保留）后
   `outbound F1 precise`；出库后任何改送都返回 `ALREADY_SHIPPED`。

## HTTP API（`node cli.mjs serve`）

`GET /health`、`GET /api/case`、`GET /api/board?at=`、`GET /api/gaps`、
`GET /api/review?at=`、`GET /api/trace/:unit`、`GET /api/scan?unit=&order=&at=`、
`GET /api/qualification`、`GET /api/compare?unit=&zone=`；
`POST /api/tasks`、`POST /api/tasks/:id/run`、`POST /api/releases/sign`、
`POST /api/releases/candidate`、`POST /api/reroute`、`POST /api/outbound`。
变更操作落盘同一台账；冲突（待复验出库、窗口满、已出库改送等）返回 HTTP 409 与
机读 `error.code`。

## 代码结构

```
cli.mjs                  命令行入口（JSON 默认 / --human 中文）
src/intervals.mjs        闭区间运算、误差全域判定、avg 可行槽域
src/case-model.mjs       case.json 校验/归一化、元组解析、方向映射、更正适用
src/comparison.mjs       双报告对照、传递性评估、区域覆盖审计与缺段
src/qualification.mjs    订单资格状态机（FORMAL / CANDIDATE / NOT）
src/instruments.mjs      S(avg)/R,E(raw) 适配器、脚本回放与确定性合成
src/project.mjs          事件溯源台账、工作流闸门、持久化、扫描、追溯、看板
src/audit.mjs            对照缺口与出库后复核
src/demo.mjs             canonical 场景与 33 条检查、中文报告
src/server.mjs           零依赖 HTTP API
src/render.mjs           CLI 中文渲染
src/index.mjs            库入口
test/                    domain / workflow / cli+http 共 34 个测试
```

