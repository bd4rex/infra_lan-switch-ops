# 运维服务器 · 基础巡检与扩展发现

内网运维平台的服务器侧：只读 SNMP 巡检 → SQLite 持久化 → nginx 发布。展示工作台提供终端定位、独立无线页、设备详细指标、历史曲线和现场固定拓扑；通过回环 API 读取轻量版本、概要、按需明细、维护拓扑与历史曲线。[新版界面与部署说明](UI.md)

## 离线测试与运行质量

在仓库根目录执行 `python3 -B ops-server/tests/run_all.py`，Windows 可使用 `python -B ops-server/tests/run_all.py` 配合 WSL。入口自动运行 Linux Python 测试、Node.js 测试与页面脚本语法检查。按功能复测见[测试目录说明](tests/README.md)。

在工作台左栏打开「采集质量」和「链路中断」。支持最近 2 小时、24 小时和 7 天。时效和部署口径见[可靠性手册](RELIABILITY.md)。

## 基础巡检、关系发现与开源来源对照

基础巡检沿用既有十分钟调度与每日备份。扩展发现使用自己的 systemd timer，每小时 05 分 45 秒、35 分 45 秒读取登记对象和被动邻居。两者分别加锁、记日志和发布结果。设备关系页面显示采集端、观察端、对端接口、取证方法、证据强度与采样时间。[关系判读、开源参考和部署说明](RELATIONSHIPS.md)

试点采集在每小时第 15、25、45、55 分的第 45 秒各处理一个已登记的观察设备。Netdisco 查询活动节点，LibreNMS 提供接口、转发表和链路；页面保留原时间与管理域，按 VLAN、MAC 和端口交叉核对。[开源来源取数与维护](PROVIDERS.md)

## 目录职责

| 文件 | 职责 |
|---|---|
| `providers/` | 两套受限观察服务的容器编排、轮转与只读 API 汇总。 |
| `web/provider-evidence.html` | 试点样本、匹配记录与可追溯观察位置。 |
| `collector/inspect.py` | 巡检主程序：SNMP 采集 → 入库 → 导出 index/rollup/events/health/latest → 快照明细 JSON |
| `collector/targets.example.json` | 基础目标清单格式。实际 `targets.json` 仅在服务器本机维护。 |
| `collector/backup.py` | 每日双库在线备份、快照及页面、配置、密钥和维护拓扑，保留 14 天的恢复集 |
| `collector/make_topo.py` | 从盘点数据生成 `web/topo.json`（拓扑图数据源，变更拓扑后重跑） |
| `web/dashboard.html` | 巡检看板单页，使用版本清单、按需设备详情与历史 API |
| `web/inventory.html` | 设备盘点页（查看器，支持 `?q=` 深链；由 dashboard 设备抽屉联动） |
| 部署侧 `current/overview.html` | 独立保存的现场夜间报告。 |
| 部署侧 `data/topo.json` | 历史盘点派生的布局，由现场数据生成。 |
| 部署侧私有报告目录 | 现场巡检、复核和交接报告。 |
| `nginx/ops-dashboard.conf` | nginx 站点配置（8083，仅放行指定的静态导出） |

## 服务器上的布局

```
/srv/ops-dashboard/
  current/            dashboard.html / inventory.html / overview.html
  data/               ops.db + history/YYYYMMDD/snap-HHMMSS.json
                      + index.json / rollup.json / events.json / health.json / latest.json / topo.json
  collector/          inspect.py / targets.json / backup.py / run.log
  backup/             ops-YYYYMMDD.db + 导出层关键文件副本
```

- nginx：`/etc/nginx/sites-available/ops-dashboard`（见 nginx/），reload 前先 `nginx -t`
- ufw：8083 仅允许 现场允许的管理网段
- 基础采集账户的 crontab：`*/10 * * * * python3 /srv/ops-dashboard/collector/inspect.py`；`7 0 * * * python3 /srv/ops-dashboard/collector/backup.py`

## 数据规模与保留

- 快照频率 10 分钟/轮；**保留 30000 份（约 6.9 个月）**，超限整目录删最旧一天并同步删库行
- 表规模（6 个月）：snapshots ~3 万行、metrics ~270 万行、events 按实际
- 磁盘估算：JSON ~720MB + DB ~300MB ≈ 1.1GB
- 页面常驻检查版本清单，仅重新读取变化的数据。基础索引覆盖近 432 份，长期趋势使用每日汇总。

## 恢复步骤（换机器/重建）

完整工作台应先按[可靠性升级和恢复手册](RELIABILITY.md)在新目录还原。下列原基础模块步骤只适用于单独恢复既有基础巡检，需同时保留索引引用的逐轮 JSON。

1. 装 nginx，放 `nginx/ops-dashboard.conf` 到 sites-available，软链 sites-enabled，`nginx -t && systemctl reload nginx`
2. ufw 放行 8083（限 现场管理网段）
3. 拷贝 `collector/` 到 `/srv/ops-dashboard/collector/`；恢复最近一份 `backup/ops-*.db` 到 `/srv/ops-dashboard/data/ops.db`（或从 history JSON 回填——inspect.py 首轮会自动按时间序回填建库）
4. 拷贝 `web/` 页面到 `/srv/ops-dashboard/current/`；`topo.json` 放 `data/`
5. 安装 crontab 两行（巡检 + 备份）
6. 手跑一次 `python3 inspect.py` 验证，`curl <管理服务器>:8083/` 应 200

## 告警与健康度

- `data/health.json`：`ok=0` 当在线数低于 `ALERT_ONLINE_MIN`（默认 80）时触发，页面顶栏出红条
- 连续异常在 run.log 记 `ALERT` 行；可选 webhook：在 crontab 前置 `ALERT_WEBHOOK=...` 环境变量
- 采集停摆的兜底信号：页面顶栏"采样 X 分钟前"超过 ~25 分钟变黄

## 口径说明（重要）

- 错误计数是设备侧**累计值**，差值只代表两次采样之间
- **Aruba 2930F 家族的 ifInErrors 是平台汇总口径**：已按型号自动识别（`is_platform`），
  其错误差值只记"平台计数"事件并默认在页面隐藏，不参与异常判定；离线/重启/端口 down 不受豁免
- 设备重启或计数器清零会使差值失真，前端已按启动时长回落判断

### 新部署的私有资料

先将授权目标清单放置于基础采集目录的 `targets.json`，基础只读凭据由 `SNMP_COMMUNITY` 或同目录权限 0600 的 `.snmp-community` 提供。恢复已有站点时保留实际基础程序、清单及原调度。本次扩展安装无需替换它们。现场盘点视图读取本机导出的 `data/inventory-source.js`。可用 `python3 make_topo.py --inventory <私有盘点JSON> --data-dir <发布目录>` 从同一输入生成布局及视图数据。独立现场报告按需恢复到 `current/overview.html`。真实清单、拓扑实例、诊断报告和凭据均不随公开源码分发。

基础程序安装模板也修正了旧版 GETBULK 回退未真正发送 GETNEXT 的兼容问题。既有基础任务保留原程序；此模板改动在单独升级基础采集器后生效。扩展任务有独立、经过测试的读表实现。
