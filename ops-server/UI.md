# 运维工作台：结构、证据与实时状态

页面围绕三个问题组织：现在需要关注什么，某个终端在哪里，这个判断依据哪个时间的什么证据。

## 页面

- `power.html` 可看整机预算、分配余量、端口实测瓦数、拒供、短路与过载增量以及邻居和 AP 状态。选择交换机或端口打开功率历史。端口编号通过已核实的命名规则与接口对齐，无法匹配的仅显示 PSE 索引。

- `dashboard.html`：值班概览、设备状态、事件、固定拓扑、快照对比与历史。首页突出核心与楼宇链路、无线、设备健康；互联网出口保留“待接入”。
- `other-devices.html`：统一终端定位。支持名称、IP、不同分隔符的 MAC、已有位置、AP、SSID、VLAN 和端口线索。并列呈现登记设备、交换机地址记录、无线 AP 和终端关联。
- `wireless.html`：控制器 → AP → 射频 → 终端。保留 AP 离线/缺测记录，显示独立观测时间。AP 可下钻到射频、关联终端和已保存的负载历史。
- `provider-evidence.html`：继续核对原有 Netdisco / LibreNMS 来源回执，不改变既有批量发现和轮转任务。
- `network.html#logical` 按管理域和 VLAN 关联三层接口、网段、交换机映射、SSID 和当前终端证据。输入 IPv4 可按掩码查找匹配网段。仅含地址的三层接口是候选网关，实际默认网关仍需终端或 DHCP 配置确认。
- `network.html#assets` 单独汇总设备、控制器、外设与 AP，按登记区域、用途、型号和角色过滤，保留拓扑展示名与登记名的关联。
- `network.html#coverage` 从只读 `/api/coverage` 读取按字段统计的回执，按型号列出 CPU、内存、温度、光模块、PoE 等有有效返回的设备数。光功率只核对接口运行中且模块参考上下限有效的记录。接口无效值、空表和默认桥接证据分开呈现。
- `inventory.html`：明确标为历史资产台账；其中状态、累计计数与拓扑示意不冒充当前状态。

所有页面共用 `shell.css`、`shell.js` 和 `compact.css`。默认使用浅灰背景、白色面板和青绿色导航，也可切换深色。左侧导航支持折叠，宽屏和小屏分别保留偏好，移动设备通过菜单按需展开。图表库 Chart.js 与官方设备图标随站点发布。

拓扑图标使用 [Cisco 官方网络图标](https://www.cisco.com/c/en/us/about/brand-center/network-topology-icons.html)中的原始 PNG，未改色、裁剪或重绘。资产和来源记录位于 `web/vendor/cisco/`；图标表示设备类别，真实厂商仍以名称和型号为准。

## 现场固定拓扑

`GET /api/topology` 返回独立保存的结构。初始版本是从实际 LLDP 关系生成的**发现草案**，不代表现场确认。节点由稳定标识关联到采集对象，显示名称可单独修改。

管理员可以拖动节点、修改名称/区域/备注、修正端口并补充连线，然后保存草案或勾选现场确认。结构保存后，设备离线、采集失败或不再出现在发现结果中，均不会自动删除节点和连线；状态变为不可达/待更新，流量单独失效。新发现只提示待核对。

无需先进入维护即可拖动；位置调整进入未保存状态，刷新数据不会重排节点。按骨干、全部、楼宇和设备聚焦分别保存坐标；关闭页面前提示未保存修改。维护中可选择路由器、三层交换机、交换机、无线控制器或 AP 图标。

`topology-map.js` 和 `topology-map.css` 使用 SVG 连线和可聚焦的设备、速率按钮。骨干按直连设备分列，全网沿实际邻接关系分支，楼宇按路径排布。窄屏与桌面分别保存位置。标准视图按可读字号排布，全图按钮可缩放到完整范围。

每组链路显示两个有向箭头，箭头指向接收设备。A→B 使用 A 的 TX，或在同一有效观察端 B 的 RX；B→A 反之。详情和历史曲线直接显示发送设备→接收设备，并注明观察端和采样时间。平行接口默认折叠，同一观察端的唯一成员求和，不能重复累计链路两端。成员可展开。无有效采样显示缺测，断开链路保留并标记 DOWN。

灰色标注显示接口报告速率、聚合成员关系，以及已确认的光纤/网线/DAC/AOC等介质和线路说明。部分成员的特征带数量标识，未知介质留待现场确认，不从设备名称推断。运行带宽按在线成员报告速率估算。两端速率冲突、聚合属性不确定或双向流量不完整时不推算总占用。新增错误只汇总采样端在用成员的可比区间。

保存使用 `PUT /api/topology`，必须带维护密钥和当前版本号。密钥仅存于服务器 `relations/site/topology-edit.key`，权限 0600，不写进页面、仓库或浏览器存储。版本冲突返回 409，错误密钥返回 403。每次保存前，将旧版本留在 `/srv/ops-dashboard/topology/history/`，可由管理员恢复。

`ops-topology@.service` 只监听服务器回环端口 18763，由既有 nginx 入口转发。它只维护拓扑文件，历史查询使用 SQLite 只读连接并允许创建共享锁文件；不下发交换机或控制器配置。

并行维护来源采集页面时，可使用 `nginx/ops-dashboard-ui-overlay.conf`。将示例主机名替换成实际管理地址，并作为 `sites-enabled/zz-ops-dashboard-ui` 加载，保留原 `ops-dashboard` 为 8083 的默认站点。覆盖站点仅处理三条新增数据路径和 `/api/`；其余请求用固定内部 Host 转交原站点，所以原有来源功能新增路径仍能生效。禁止把覆盖站点设为默认站点；配置内的内部 Host 防护在默认站点缺失时返回 503，避免递归转发。上线验证新接口、原来源接口、静态页面、私有文件 404 和未认证写入 403。回退覆盖配置时移除该符号链接，执行 `nginx -t` 后重新加载，原站点不需要恢复旧副本。

## 详细采集

`relations/collect_metrics.py` 使用现有关系采集配置的已登记对象与本机只读凭据，不扩展扫描网段。只执行 SNMP GET / GETBULK / GETNEXT。

- 每十分钟的第 1 分 30 秒错峰开始，四个并发读取器，常规读取预算最多 235 秒，并受下一轮基础巡检前的让行窗口约束。
- 单设备通常最多 30 秒，大型 S5500V3 最多 65 秒，两台 AC 最多 85 秒。较旧/尚无详细数据的设备优先；部分表项保留质量标记，不能把缺测解释为零。
- 既有基础采集器、crontab、发现调度及外部观察服务均保持各自职责。
- 端口读取 IF-MIB / IF-X：名称、备注、启用/连接状态、带宽、64 位字节和报文计数、广播/组播、错误/丢弃、计数中断时间。
- ENTITY-MIB 提供实体名称、型号、软硬件版本与序列号。厂商表补充 CPU、内存、温度、电源/风扇、PoE、光模块、聚合、堆叠与以太网细分错误；具体支持情况以每个表/字段回执为准。
- Aruba 的 WLSX-WLAN / USER / SYSTEMEXT，以及 H3C 的 DOT11-APMT / STATION / ENTITY-EXT 提供无线关联和设备健康。原始指标名、枚举、单位保留在采集配置和明细中。

OID 来自部署中现有 LibreNMS 厂商 MIB，由 Net-SNMP 解析为数字 OID，固定于 `metric-profiles.json`。参考 [H3C 实体扩展 MIB](https://www.h3c.com/en/d_202506/2543427_294551_0.htm)、[H3C AP 管理 MIB](https://www.h3c.com/en/Support/Resource_Center/EN/Home/Wireless/00-Public/Reference_Guides/MIB_Companion/H3C_Wireless_Products_MIB_Reference_E58xx_R56xx-22/12/202410/2282116_294551_0.htm) 和 [LibreNMS Aruba MIB 目录](https://mibs.librenms.org/vendors/aruba/)。

## 数据与判读

`data/telemetry.json`、`data/wireless.json` 分别原子发布。页面每分钟核对 `/api/versions`，接口版本变化时才重读。首页使用 `/api/summary`，展开设备抽屉后以设备稳定 ID 请求 `/api/device`。SQLite 历史位于 `relations/metrics-state/metrics.sqlite3`，保存活跃/有新增错误接口及 AP 的采样，保留 30 天。`GET /api/series` 按设备与接口/AP 参数查询，最多返回 1000 点，缺测区间不连线。现有基础巡检历史继续按原策略保留。

流量 = 同一接口相邻有效 64 位字节计数之差 × 8 ÷ 实际采样秒数。首次读取、间隔超过 30 分钟、重启、计数回落、接口中断时间改变或差值超过接口带宽时，不生成速率。设备错误只看有效区间增量；2930F 平台计数不参与基础错误告警。实体 `entityAbsent` 表示未安装，不当作硬件故障。

“持续变化”只在相邻有效区间内同类新增错误/活跃端口下降连续出现时成立。历史事件的“连续两轮”不表示当前故障仍在持续。设备不应答、来源失败、空表、不支持、过期和确认正常分别展示。

当前接入线索逐端口核对来源任务、观测时间与两源时间差，其他位置的新记录不能更新旧端口的时效。无线定位依据控制器关联表。H3C 的射频人数只在关联、映射和射频表完整且可对应时由关联表汇总，并标明来源。登记名称只有在已验证的硬件绑定、管理域和 VLAN 一致时才与无线终端关联，不能只按 IP 认领。Aruba 的 `wlanStaRSSI` 在所用 MIB 中定义为 SNR；界面按该含义显示。部分速率和功率字段保留厂商原值，不强行换成未经核实的单位。

## 终端身份索引

`ops-endpoint-index.timer` 是明确启用的内网检索功能。它每五分钟读取现有私有 `candidate-map.json`，只投影稳定代号、MAC、IP 线索和 VLAN 到 `data/relations/endpoint-search.json`。不读取 API 凭据、不增加网络探测、不修改原观察任务。该索引含内部设备地址，应沿用管理网访问限制，不发布到公网、源码仓库或公开报告。

## 验证和回滚

新安装、调度窗口与升级恢复的具体步骤见[可靠性手册](RELIABILITY.md)。

首次安装时，将 `ui_server/topology_api.py`、`providers/endpoint_search.py` 和 `providers/publish_endpoint_index.py` 放到服务器 `ui-server/`；将新增指标采集文件及 `metric-profiles.json` 放到既有 `relations/`。为运行账号建立 `topology/` 和 `relations/metrics-state/`，目录权限 0700；用安全随机数生成 `relations/site/topology-edit.key`，设为该账号所有、0600，不复用设备密码。安装对应 systemd 单元，更新 nginx 的精确允许路径并检查后再加载。启用拓扑服务、指标 timer 与身份索引 timer；原观察任务继续使用自己的程序和配置。

`current/` 中的全部新增脚本、样式和 `vendor/` 必须一起发布。现场保存的 `overview.html` 以及私有 `data/inventory-source.js` 应保留。恢复维护拓扑时，连同 `topology/current.json` 与版本历史一并恢复；新历史数据库使用 SQLite 在线备份方式复制。

```sh
python3 -m unittest discover -s ops-server/tests -v
node --test ops-server/tests/ops_model.test.cjs ops-server/tests/topology_data.test.cjs ops-server/tests/network_model.test.cjs
```

验证包括计数重置/回绕、64 位计数精度、过期数据、连续区间、MAC 格式、AP 缺测留存、身份导出白名单、固定结构的版本冲突与备份。上线还需验证真实读数、搜索、深链、拓扑维护、历史图表与窄屏；替身测试不代表长期容量验收。

部署前保存 `current/` 和 nginx 配置，并记录新增服务。回退时恢复该版本页面和 nginx 配置（先 `nginx -t`），停止 `ops-metrics@<账户>.timer` 与 `ops-endpoint-index.timer`，再按需停止拓扑 API。不要停止原基础采集或关系发现。维护拓扑和新历史可以继续保留以便恢复。

## 供电和主干速率

- 在主干图单击楼宇汇聚查看直接下挂。接入层若有串接，可在节点详情继续展开。上方路径可以逐级返回。下挂层次按距核心的最少跳数展示，不用于判断生成树转发状态。点 PoE 设备详情进入供电面板。
- 对端无 LLDP 时，现场可在受限的 `topology/learned-links.json` 保存经核实的聚合方向线索。该文件为数组，每条含唯一 id、a、b、aPort、bPort、aSeries、bSeries、observedAt、label、members、vlans。两台资产标识一致、拓扑尚未确认且无冲突时才显示虚线。页面不会把推断写入维护拓扑。聚合两端的成员配对需要独立核实。
- 30 秒速率和 10 分钟端口增量具有不同的统计周期。展开链路或设备详情核对观察端、采样时间和实际间隔。快速数据缺失会回到已标明的详细采样或留空。单根线路的短脉冲与微中断可能落在采样间隔内。
- 功率占用比较整机实测和额定值，余量优先扣除已分配值。采用设备报告的预警百分比，缺失时使用 80% 作为参考。已确认的端口功率上限达到 90% 时提示复核。拒供记录、过载、短路、供电中断和数据链路断开分别判定。历史累计数只在端口详情中对照。
- 终端定位页可按完整 MAC 查看接入历史，使用已有维护密钥。请经受信任的管理路径访问。结果为采样证据，不能证明使用人身份或两次采样之间始终连接。
