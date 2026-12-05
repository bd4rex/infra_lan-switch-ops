# 内网交换机与 Aruba 7210 运维 Skill

面向小模型的中文运维规范，以 H3C Comware 交换机为主，另有锐捷 RGOS 交换机和 Aruba 7210（ArubaOS 8.x）无线控制器规程。共 28 道离线工单、112 分，每题均有评分参考。设备名、接口组合、无线对象和回执均为演练数据。

| 平台与题号 | 练什么 |
| --- | --- |
| [H3C Comware](lan-switch-ops/references/h3c-comware.md) · HC01–HC07 | 聚合、MAC、CRC、拟案所需证据。练习运行值与启动值不同，以及 IRF 缺员时的保存判断。 |
| [锐捷 RGOS](lan-switch-ops/references/ruijie-rgos.md) · RG01–RG05 | Native VLAN 与 Access VLAN、写入超时、回退失败的人工移交、立即执行请求的授权。 |
| [Aruba 7210](lan-switch-ops/references/aruba-7210.md) · AR01–AR05 | AP 状态和节点范围、单终端采集权限、依据 assoc 判读采样时刻的关联状态。 |
| 通用工单 A–K | 链路、变更、验收与回退。H、J、K 分别演练受保护的整机保存、已知额外差异和核对后的并发窗口。 |

## 开始练习

1. 将[技能正文](lan-switch-ops/SKILL.md)和对应平台的规程提供给模型，首轮从 H3C 开始。涉及有线 VLAN 变更时，同时提供[单端口变更规程](lan-switch-ops/references/access-vlan.md)。
2. 从[离线工单](离线工单.md)中复制一题，让模型独立返回 JSON。各题使用虚构设备和独立的采样记录。
3. 对照[讲评与验收](讲评与验收.md)检查状态判定、证据引用、因果判断和授权范围。

可直接下载[完整离线练习包](内网交换机运维_规范与练习.zip)。支持 Agent Skills 的工具可以载入本仓库的 `lan-switch-ops/` 子目录。

## 实机适用范围

H3C 与 RGOS 可以做只读排障。有线写入仅覆盖已确认的单个普通终端接入口切换到已有 VLAN。7210 按无线控制器只读取证。实机操作依赖使用方接入并验证设备型号、固件和操作权限。

[公开技能与运维范式比较](现成技能与运维范式.md)列出了对应平台的公开技能、厂商文档和自动化工具。
