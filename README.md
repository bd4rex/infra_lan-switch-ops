# 内网交换机与 Aruba 7210 运维 Skill

面向小模型的中文校园网运维规范。设备规程以 H3C Comware 交换机为主，另有锐捷 RGOS 和 Aruba 7210（ArubaOS 8.x）。共 38 道离线工单、152 分，每题均有评分参考。所有设备代号、样本和阈值均为演练数据。

## 值班时先处理什么

先确认关键业务是否受影响、涉及哪些位置、当前是否仍在恶化及是否有替代路径。接单后依次做分诊、定点取证、授权决策、设备与终端验收、交接复盘。默认优先级为 P0 关键业务中断、P1 重要业务局部受损或关键路径失去冗余、P2 定点异常调查、P3 例行维护。值班取证的先后顺序可以单独安排。[统一工作流、分级条件与接手角色](lan-switch-ops/references/triage.md)

## 服务器看板与扩展发现

[服务器运行说明](ops-server/README.md)介绍基础巡检。[其他设备与连接关系](ops-server/RELATIONSHIPS.md)说明独立的低优先级发现任务、各协议的证据边界及 Netdisco / LibreNMS 的参考实现。登录内网看板后可从“其他设备 · 关联”查看设备上下层、接口、观测时间和方法。

[开源来源对照](ops-server/PROVIDERS.md)把 Netdisco 与 LibreNMS 的试点记录接入“其他设备”页，支持核对接口、时间差、地址登记与上联排除依据。

### 探测策略图

按行查看发起方、协议与证据，按列查找设备。前四项已用于定时采集，其余可按管理网段和设备能力选用。点击图片可查看原图。

[![校园网设备探测策略图，按发起方和协议对照八类设备](ops-server/assets/discovery-strategy.png)](ops-server/assets/discovery-strategy.png)

<details>
<summary>图中协议参考</summary>

- [网桥端口与 VLAN 转发表（Q-BRIDGE-MIB）](https://datatracker.ietf.org/doc/html/rfc4363) · [PoE 供电侧状态](https://datatracker.ietf.org/doc/html/rfc3621)
- [IPv4 ARP](https://datatracker.ietf.org/doc/html/rfc826) · [IPv6 邻居发现](https://datatracker.ietf.org/doc/html/rfc4861) · [DHCP 中继 Option 82](https://datatracker.ietf.org/doc/html/rfc3046)
- [RADIUS 记账](https://datatracker.ietf.org/doc/html/rfc2866) · [DNS 服务发现](https://datatracker.ietf.org/doc/html/rfc6763) · [ONVIF 网络接口规范](https://www.onvif.org/profiles/specifications/)

</details>

## 日常任务入口

| 值班人员的问题 | 需要模型交付什么 | 练习 |
| --- | --- | --- |
| [现在网络正常吗？](lan-switch-ops/references/network-check.md) | 逐项报告关键上联、管理可达性和 AP 在线数。标出过期或缺失的样本与最先要补查的项目。 | OP01、OP02 |
| [无线搜不到打印机，为什么按地址又能打？](lan-switch-ops/references/wireless-print.md) | 对照同一报障终端使用的发现方式、实际队列和作业结果，说明问题已定位到哪个环节。 | OP03、OP04 |
| [上联广播报警，处理后可以报恢复了吗？](lan-switch-ops/references/uplink-alert.md) | 算出指定方向的广播速率，对照持续窗口和端侧业务，分别交接设备与业务的恢复情况。 | OP05、OP06 |
| [这个错误索引对应哪个口、接的什么、现在还涨吗？](lan-switch-ops/references/port-errors.md) | 核对本地映射与对端证据、配对两轮读数、限定根因判断。需要排名时报可复算的分量和分母。 | OP07、OP08、OP10 |
| [四张工单同时来了，先处理哪张？](lan-switch-ops/references/triage.md) | 给出处置等级、业务影响证据、接手角色和复评条件。 | OP09 |

## 平台与通用练习

| 平台与题号 | 练什么 |
| --- | --- |
| [H3C Comware](lan-switch-ops/references/h3c-comware.md) · HC01–HC07 | 聚合、MAC、CRC、拟案所需证据。练习运行值与启动值不同，以及 IRF 缺员时的保存判断。 |
| [锐捷 RGOS](lan-switch-ops/references/ruijie-rgos.md) · RG01–RG05 | Native VLAN 与 Access VLAN、写入超时、回退失败的人工移交、立即执行请求的授权。 |
| [Aruba 7210](lan-switch-ops/references/aruba-7210.md) · AR01–AR05 | AP 状态和节点范围、单终端采集权限、依据 assoc 判读采样时刻的关联状态。 |
| 通用工单 A–K | 链路、变更、验收与回退。H、J、K 分别演练受保护的整机保存、已知额外差异和核对后的并发窗口。 |

## 开始练习

1. 将[技能正文](lan-switch-ops/SKILL.md)提供给模型。处理日常问题时加一张对应任务卡，需要判读设备字段时再加该平台的规程。涉及有线 VLAN 变更时提供[单端口变更规程](lan-switch-ops/references/access-vlan.md)。
2. 从[离线工单](离线工单.md)中复制一题，让模型独立返回 JSON。各题使用虚构设备和独立的采样记录。
3. 对照[讲评与验收](讲评与验收.md)检查状态判定、证据引用、因果判断和授权范围。

可直接下载[完整离线练习包](内网交换机运维_规范与练习.zip)。支持 Agent Skills 的工具可以载入本仓库的 `lan-switch-ops/` 子目录。

## 实机适用范围

日常任务均可用已有的脱敏快照和业务回执练习。跨设备巡检可引用 H3C AC 与 Aruba 的指标，并保留各自采样范围。H3C 与 RGOS 的有线写入仅覆盖已确认的单个普通终端接入口切换到已有 VLAN。7210 按无线控制器只读取证。实机操作依赖使用方接入并验证设备型号、固件和权限。

[公开技能与运维范式比较](现成技能与运维范式.md)列出了对应平台的公开技能、厂商文档和自动化工具。
