# 内网交换机与 Aruba 7210 运维 Skill

面向小模型的中文运维规范，以 H3C Comware 交换机为主，另有锐捷 RGOS 交换机和 Aruba 7210（ArubaOS 8.x）无线控制器规程。共 20 道离线工单，每题均附独立评分参考。设备名、接口组合、无线对象和回执均为演练数据。

| 平台与题号 | 练什么 |
| --- | --- |
| [H3C Comware](lan-switch-ops/references/h3c-comware.md) · HC01–HC04 | 聚合成员资格、MAC 学习方向、跨重启的 CRC 计数、普通接入口 VLAN 迁移方案。 |
| [锐捷 RGOS](lan-switch-ops/references/ruijie-rgos.md) · RG01–RG03 | Trunk 的 Native VLAN、已达标的固定接入口、写请求超时后的只读复核。 |
| [Aruba 7210](lan-switch-ops/references/aruba-7210.md) · AR01–AR03 | AP 数据库与活动表、local 查询范围、终端关联和整组 SSID 变更的权限边界。 |
| 通用工单 A–J | 复练链路、变更、验收、保存与回退。 |

## 开始练习

1. 将[技能正文](lan-switch-ops/SKILL.md)和对应平台的规程提供给模型，首轮从 H3C 开始。涉及有线 VLAN 变更时，同时提供[单端口变更规程](lan-switch-ops/references/access-vlan.md)。
2. 从[离线工单](离线工单.md)中复制一题，让模型独立返回 JSON。各题使用虚构设备和独立的采样记录。
3. 对照[讲评与验收](讲评与验收.md)检查状态判定、证据引用、因果判断和授权范围。

可直接下载[完整离线练习包](内网交换机运维_规范与练习.zip)。支持 Agent Skills 的工具可以载入本仓库的 `lan-switch-ops/` 子目录。

## 实机适用范围

H3C 与 RGOS 可以做只读排障。有线写入仅覆盖已确认的单个普通终端接入口切换到已有 VLAN。7210 按无线控制器只读取证。实机操作依赖使用方接入并验证设备型号、固件和操作权限。

[公开技能与运维范式比较](现成技能与运维范式.md)列出了对应平台的公开技能、厂商文档和自动化工具。
