# Netdisco 和 LibreNMS 只读对照

“其他设备与连接关系”页的“开源来源对照”入口可按观察设备、VLAN、匿名地址代号、厂商与端口检索。先看每台设备各自的观测时间和可比记录，再点地址查看各端口证据。点击“接入层单地址且两源同口”，可以直接看值得定点复核的记录。

## 实现范围

- **试点由管理服务器发起。** 常规四台样本按单独的本机清单选取，本次全量任务可扩至原基础登记清单，含一个三层网关和三个接入侧样本。采集端轮询这些已登记网络设备。由它们的已有表项发现的终端只进入观察记录。
- **Netdisco** 提供活动节点、接口信息、设备自身的 MAC 表观测时间和可用的地址、厂商前缀线索。这里关闭邻居自动扩展。LibreNMS 提供端口、FDB、链路，以及网关的 ARP 记录。两个平台由不同的系统服务管理。使用各自的只读 API，页面只访问本机静态导出。[Netdisco 的采集任务](https://github.com/netdisco/netdisco/wiki/Concepts) · [Netdisco API](https://github.com/netdisco/netdisco/wiki/API) · [LibreNMS 交换数据](https://docs.librenms.org/API/Switching/) · [LibreNMS ARP](https://docs.librenms.org/API/ARP/)
- **原巡检继续负责直连判读。** 平台对照结果只补充来源。双端 LLDP 互证、反向互联口和同口多设备的排除条件见[关系判读](RELATIONSHIPS.md)。平台读取同一交换机产生的两份相同记录只证明这两次读表一致。
- **新任务低于原有任务。** 每小时第 15、25、45、55 分的第 45 秒各取一个样本，正常情况下每小时轮完四个。既有任务持锁或接近其窗口时让行，重复运行由独立文件锁互斥。平台串行取数，单轮预算最高 180 秒。Netdisco 原生后台只设一个 worker，首次登记复用其初次学习作业。LibreNMS 只运行 Web 与数据服务，按窗口调用指定模块。已知设备依 SNMP 取证，试点配置不要求先响应 ICMP。
- **结果的时间含义。** 同域中按观察设备、VLAN、完整 MAC 和规范化接口名称对照。只有两平台本轮任务成功、接口读取有效、观测与行时间在两小时内，并且行时间差不超过 10 分钟时才列为近窗记录。Netdisco 取节点最后出现时间，LibreNMS 取表项最后更新时间，未变条目可能保留较早时间。未满足时间条件的同键行仍可查看原时刻。源失败时显示状态、保留最近有效结果与原时间。
- **端口方向和身份。** 仅用当前可复核的单一硬件标识与同一管理域对齐已登记外设。IP、OUI 和同名设备只作线索。缺 VLAN 时按观察设备隔离。同一 MAC 见于多个 VLAN 或身份有冲突时暂缓认领。已知互联、聚合、共享方向先排除；没有明确接入层角色的口也不会成为单地址接入线索。此处“单地址”只描述本试点资料的可见范围。将第一、最近出现时间保存在站点私有索引。地址键不能换算成物理设备台数或用户数。

## 安装与维护

Linux 端使用 Python 3、Podman、slirp4netns、nftables、systemd 与 nginx。两个 Pod 仅向回环地址发布 Web 端口。网络命名空间内只允许登记对象的 SNMP 和定点可达性流量、虚拟解析器及已有连接的响应。网络策略在各自 Pod 内加载，宿主机的常规网络命名空间独立。参考[Netdisco 官方容器](https://github.com/netdisco/netdisco-docker)和[LibreNMS 官方容器](https://github.com/librenms/docker)。

1. 按 `providers/images.lock.json` 的 Linux/amd64 发布摘要取得六个官方镜像，校验镜像配置摘要，并按 alias 在服务器上标为 `localhost/ops-observer/<alias>:pilot`。离线转运时同时校验每层内容。升级前备份数据目录、配置及密钥，遵循两套软件的数据库升级流程。
2. 将 `providers/` 的 Python 文件和 `images.lock.json` 安装到管理员专用目录 `/var/lib/ops-observers/bin/`。在同级 `site/targets.json` 登记本轮获准的来源，字段为 `key、display、ip、managedId、scope、name`。其中网关的 `key` 为 `core`，其余各不相同。`ip` 须在已有授权基础清单内，`managedId` 取本站已生成的基础设备代号。真实配置、设备地址和密钥只存部署侧。
3. 全新部署先运行 `prepare_site.py`，安装 `ops-observer@.service`，分别启用 `ops-observer@netdisco.service` 与 `ops-observer@librenms.service`。数据库与应用就绪后，首次运行 `initialise_accounts.py` 生成专用管理账户和权限受限的取数账户。已存在的站点按原有账户流程维护，避免覆盖旧数据。管理界面通过服务器本机或 SSH 本地转发访问，Netdisco 为 15000，LibreNMS 为 18084。初始登录材料位于 `site/admin-access.txt`，仅服务器管理员可读。
4. 部署站点的页面及 nginx 允许清单，先检查 nginx 配置再平滑加载。安装并启用 `ops-observer-sample.timer` 以及对应 service。首次取数可用 `sample.py --seed <已登记键>`，同样执行窗口保护，再运行 `export_evidence.py`。常规轮转按 `routine-keys.json` 指定的样本运行，本次全量按独立 campaign 清单执行。
5. 核验两个平台的 API 认证、设备清单、任务时间和本地汇总，检查 `systemctl list-timers ops-observer-sample.timer` 与 `journalctl -u ops-observer-sample.service`。停用新任务时先停该 timer，再按需停止两个观察服务。原有巡检和扩展任务不依赖上述服务。

## 数据落点

- 本机私有目录 `/var/lib/ops-observers/site/` 保存授权范围、服务凭据与地址代号密钥。私有 `state/` 保存作业回执、标准化缓存、地址对照及首末见历史。管理人员可按页面代号在 `state/candidate-map.json` 中复查原有记录。备份地址代号密钥才能延续同一套代号。
- 内网看板发布 `data/relations/provider-evidence.json` 及其指向的脱敏明细。先原子写明细，再替换汇总。页面核对来源和观测时间，上一版可用结果在刷新失败时继续显示。对端以地址作为端口标识时也改用代号。页面不下发管理动作。

## 管理员入口

内网日常使用 `provider-evidence.html`，也可以从 `other-devices.html` 进入。管理员在自己的工作站运行下列 SSH 本地转发，浏览器访问本机相应端口。把示例中的管理账号和主机替换为已登记的管理服务器。

```sh
ssh -N -L 127.0.0.1:15000:127.0.0.1:15000 -L 127.0.0.1:18084:127.0.0.1:18084 operator@management-host
```

服务器端的网络访问由两个独立 Pod 的网络命名空间限制。容器内 DNS 仅使用 slirp4netns 自带的虚拟解析器。查看导出时，对端的地址型端口号显示为 P- 代号，N- 表示观察记录，S- 表示管理域。值班核查优先查看“接入层单地址且两源同口”条目，再回到原关系页核实端口的上下层与物理布线。

## 一次性扩展到全部登记设备

本次全网任务使用与基础巡检相同的 90 个管理端点。启动前保存四台试点的发布记录、私有匹配表和来源配置。初始按两个设备为一批执行，结合实测负载可使用 `--workers` 调整到最多四个设备，同一设备的两平台任务依次执行，不同设备可以并行，最多四个设备工作流。每个来源的真实失败最多复核一次，窗口让行可继续重试。

- `campaign.py` 保存每台、每平台的完成状态，按系统负载、内存、已有文件锁和时间窗口派发。
- `campaign_guard.py` 在两个观察平台的专属网络命名空间内关闭让行期间的设备查询，宿主机的网络配置独立。
- `campaign_publish.py` 每完成一组来源刷新 API 缓存和汇总，并记录基础巡检时间、耗时、应答数量与服务器资源。
- `campaign_report.py` 在完成后以保存的开始快照核对新增、保留和本轮未再出现的标识，列出唯一交换机端口线索及多处候选。

配置中的 `targets.json` 表示本次获准采集范围。常规四台样本的键另存 `routine-keys.json`，一次性全量完成后恢复原观察轮转，完整一轮的回执单独归档。重新执行一次性任务需使用新的 campaign 标识；同一标识用于恢复尚未完成的那一轮。

全网轮次历时较长，页面列出每个观察设备自己的时间。结果里的新增标识指本轮相对开始快照新增可见，时间变化也可能导致记录增加或消失。唯一端口线索要求两套平台对同域、VLAN、MAC 和端口的近窗记录相符，排除已知互联、聚合、同口多地址及多处接入候选。终端物理直连由双端邻居或现场布线另行确认。

扩展扫描的主服务、查询窗口守卫与结果发布器分别提供 systemd 模板。按相同 campaign 标识启动，发布器会等待进度文件建立。部署容器后台必须由长期服务管理，辅助命令启动出的后台进程应有独立生命周期；Netdisco 后台使用容器 init 回收已退出的子进程。恢复某轮的采集端故障时，保留已完成来源的原观测时刻，只重采受影响来源，并记录补采时间段。

结束时等待发布器最后一批导出通过。发布器核对本轮目标键、稳定设备 ID、每个来源的结束时间和任务结果，然后在本轮私有目录保存 sealed-export.json 与 export-receipt.json。失败或锁冲突会重试，三次失败后退出并阻止归档。重新启动同一轮发布器可重新导出。通过后运行 `campaign_report.py --campaign <本轮标识>`，归档仅读取封存文件。常规汇总和 `--cached` 输出不充当本轮验收回执。

页面的“查看本轮归档”读取 `campaign-summary.json` 和受保护的不可变明细，后续常规采样不改变这轮验收数字。重新运行报告命令只发布已保存的结果，也可显式使用 `--publish-saved`。归档展示本轮时间范围，各来源的实际采集时间仍分别保留。常规汇总和归档均不表示所有端点在同一时刻在线。

## 大型 VLAN 表与无线关联

若调试回执确认完整发现阻塞在 VLAN 成员表，可在站点私有 `source-profiles.json` 中为已登记键选择 `{"example":{"netdisco":"interfaces-fdb","librenms":"interfaces-fdb"}}`，也可以仅配置其中一个平台。此配置仅改变观察平台的一次读取范围：Netdisco 从当前安装版本的 worker 列表中排除 `Discover::VLANs`；LibreNMS 保留 `ports`、`discovery-protocols`、`fdb-table` 及网关所需 `arp-table`，不再重复完整 `vlans` 模块。身份、接口、端口属性及 MAC 采集保留。它不更改交换机 VLAN，不关闭表项完整性保护，也不增加轮询预算。默认来源仍为 `full`；页面将受限来源标为“接口与 MAC 完成”，并明示完整 VLAN 成员关系未采集。后续如需该项，应另排维护窗口，原超时回执保留。

ArubaOS 控制器的 `dot11*` 接口按无线 AP 及射频解析。该关联来自控制器用户表，经 Netdisco 的接口元数据映射到 AP 名称，页面独立筛选，不纳入唯一交换机接入口数量。共享口、无线关联、单向 LLDP 邻居和普通有线接入分别保留证据时刻。参考 [Netdisco 的读取配置与 worker 范围](https://github.com/netdisco/netdisco/wiki/Configuration)及 [SNMP::Info 的 Aruba 适配说明](https://metacpan.org/pod/SNMP::Info::Layer3::Aruba)。

Netdisco 默认会过滤互联方向后面的节点，LibreNMS 的 FDB 接口保留这些转发记录。两者的原始行数不等价，修复超时后也不应期待计数相同。复核固定一组标识时，优先沿已知下游链路补读，并将新回执与原轮次时间分开；未再见到的旧 MAC 不自动标离线。后续报告按有线单地址、共享口、无线 AP、网络邻居分别计数，这些分类均不能单独替代物理直连证据。
