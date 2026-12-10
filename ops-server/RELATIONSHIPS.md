# 其他设备与连接关系

运维页面 `other-devices.html` 提供登记外设、未纳管邻居和提供证据的基础设备三个入口。选中设备可以查看每一端的名称与接口、同层或上下层方向、采样时间、推断依据，点击对端可逐跳核对。登记外设没有当轮 SNMP 应答时仍保留档案；一张表可能为空、不支持或只读到一部分，这些情况在覆盖表内区分。

## 谁发起、谁观察、谁被看到

| 角色 | 现实中的实例 | 本项目的处理 |
| --- | --- | --- |
| 管理采集端 | 管理服务器、虚拟机、受控容器或授权小型探针 | 扩展任务在管理服务器本机运行，向清单内端点发 SNMPv2c GET、GETBULK 或 GETNEXT。只访问登记地址，与响应端、请求 ID、报文上下文校验匹配。发现的邻居不会成为新的查询目标。 |
| 链路协议参与设备 | 交换机、路由器、部分 AP、IP 电话 | 设备在接口上主动交换 LLDP 通告。管理服务器读取相应代理的 LLDP-MIB。接入交换机同时维护动态转发表。 |
| 业务或三层证据源 | 网关、无线控制器、虚拟化平台、打印或视频管理平台 | 本扩展使用登记网关 IPv4 ARP 记录关联外设。控制器 AP 表、无线关联、虚拟承载、打印队列属于其他逻辑关系；本版定时任务没有采集这些平台的会话或物理连线。 |
| 被观察对象 | 打印服务器、电源卡、接入 AP、邻居交换机 | 对登记外设主动只读查系统组与管理接口。对未登记对象只记录已登记设备通告的标识。相同名称、厂商和 OUI 不单独证明一台物理设备。 |

### 关系判读

1. LLDP 本地端口号在本机 `lldpLocPortTable` 解析。远端表按 `timeMark/localPortNum/remIndex` 整键配对，读取机箱标识类型与值、端口标识类型与值、系统名及能力。优先按同作用域内唯一的机箱标识对照已登记节点。退到系统名时须唯一，且已知机箱标识不能冲突。能对上双方当前端口标识才升级为双端互证。核心、汇聚、接入、AP 的层级来自可识别角色；未知层或同级链路不强行定向。
2. 外设 IF-MIB 自身接口和登记网关的 ARP 记录在同轮获取。优先按管理地址的接口索引读取接口 MAC。ARP 使用 IP-MIB 的 IPv4 记录，只留与其他设备清单相符的行。同一作用域的同一 IP 或 MAC 有冲突时，暂缓归属。
3. 在已登记交换机上仅按上述已知 MAC 查动态 FDB 行。先根据 `dot1qVlanFdbId` 处理 VLAN 与过滤数据库的对应，再取动态状态、桥端口号和 `dot1dBasePortIfIndex`，最后查 IF-MIB 的接口名或描述。共享 FDB 或默认 BRIDGE-MIB 无法唯一给出 VLAN 时留空。从本端或对端 LLDP 识别出的设备互联口、聚合口、同一桥端口学习到多个登记外设的方向，均从独立接入口候选中排除。表中保留观察端及已知的下一跳。多个有效候选分别展示。一个接入层口的学习记录只能确定下游方向。
4. 当前轮完整返回时更新该源。遇到超时、空表含义不明、行数或运行预算上限时标出状态，历史证据保留上一次实际取得的时间。互证要求两端来自同一轮。窗口开始、结束和来源最后有效时间均随数据发布。

### 管理重要性与调度优先级

| 项目 | 基础巡检 | 扩展关系发现 |
| --- | --- | --- |
| 目标 | 原有基础设施与指标 | 登记外设、基础设备提供的邻接和学习方向 |
| 调度 | 沿用现场已有十分钟巡检与独立备份 | 独立 systemd timer，每小时 04、34 分错峰，激活后另触发一次 |
| 隔离 | 保留原程序、目标文件和原锁 | 独立锁、状态目录、发布目录及 journal。默认 4 个并发，150 秒软预算，系统服务 210 秒上限，Nice 12、空闲 I/O 类 |
| 让行 | 优先使用既有窗口 | 读取 Linux 活动文件锁，避开每十分钟开始的 75 秒，并在下一基础窗口前至少 65 秒停止派发；手工启动基础任务时，扩展停止派发新的工作块，已在途的只读请求受超时和截止时间约束 |
| 分诊 | 按业务影响处理 | 例行 P3，具体线索需要追查时可开 P2。已确认的关键业务影响按现场规则升级，不让扩展任务的运行优先级限制故障处置 |

在私有 `site.json` 的 `importance` 对象中，以管理地址或页面对象标识覆盖“关键”“重要”“一般”。登记清单也可设置 `importance`。未登记时，核心、汇聚、控制器、电源、打印的角色建议会标明来源，其他对象显示待登记。

## 运行与验收

基础目录为 `/srv/ops-dashboard`。将 `relations/*.py` 放入独立的 `relations/`，按 `site.example.json` 设置本地路径，将 `other-targets.example.json` 替换为实际授权清单。默认使用基础清单中登记的核心作为 ARP 来源；也可在 `gateways` 中明确列出已登记的网关。管理作用域使用 `scope`，同一采集端只管理其可区分的作用域。相互重叠而无法区分的管理地址应交给独立采集端处理。

凭据由本机文件 `relations/site/.snmp-community` 提供，权限 0600，配置目录与私有状态目录设为 0700。当前采集实现为 SNMPv2c，只适用于已准许这种只读管理方式的链路。现场台账、地址、拓扑、完整报告、社区字符串和生成的观测文件均保存在部署侧。将页面、JS 和 CSS 放入 `current/`，发布目录 `data/relations/` 需允许 nginx 读取生成的 JSON。nginx 配置仅放行看板所用导出，SQLite 和私有状态不对网页发布。

将 `systemd/ops-relations@.service` 和同名 `.timer` 安装到 systemd，模板实例为现场非特权采集账户。运行 `systemctl daemon-reload`，再运行 `systemctl enable --now ops-relations@<采集用户>.timer`。使用 `systemctl list-timers 'ops-relations*'` 检查下一次时间，`journalctl -u ops-relations@<采集用户>.service` 核对本轮统计。独立停用用 `systemctl disable --now ops-relations@<采集用户>.timer`；若需立即停止当轮，再停止对应 service。基础巡检的 crontab 和备份无需改动。

依次验收网页的登记外设、双端 LLDP、多个候选、上下层待确认和缺测留存。对一个接入口候选，回到设备端核对同一窗口的桥端口映射、MAC 动态状态和网关作用域。返回摘要只统计观测到的邻居标识，不能直接换算盘点设备总台数。

## 开源项目与协议依据

- **Netdisco** 最贴近“某台机器接在哪个口”。它将 SNMP、CLI 或设备 API 得到的 IP、MAC 与端口记录关联，可以按 MAC/IP 查交换机端口并保留历史。它对上联学习记录的处理值得对照。[项目说明](https://netdisco.org/) · [端口定位与节点学习实现](https://github.com/netdisco/netdisco/blob/master/lib/App/Netdisco/Worker/Plugin/Macsuck/Nodes.pm)
- **LibreNMS** 适合参考持续设备监控、可控的自动发现与链路地图。其发现与地图文档区分邻居发现和其他连接依据。本项目复用这一证据分层思路，实际轮询仍限登记来源。[自动发现](https://docs.librenms.org/Extensions/Auto-Discovery/) · [网络地图](https://docs.librenms.org/Extensions/Network-Map/)
- **NetBox** 可作为人工核验后的布线与资产台账，适合记录机柜、设备接口和线缆两端；可将观察到的链路与登记连线交叉核对。[项目与数据模型](https://github.com/netbox-community/netbox) · [线缆与端点](https://netboxlabs.com/docs/netbox/models/dcim/cable/)
- 网桥端口映射、按 VLAN 选择过滤数据库和 LLDP 本地/远端索引可对照原始定义。[BRIDGE-MIB · RFC 4188](https://www.rfc-editor.org/rfc/rfc4188.html) · [Q-BRIDGE-MIB · RFC 4363](https://datatracker.ietf.org/doc/html/rfc4363) · [LLDP-MIB 字段](https://mibs.librenms.org/mib/LLDP-MIB/)
