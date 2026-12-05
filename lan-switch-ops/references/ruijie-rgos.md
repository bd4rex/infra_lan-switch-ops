# 锐捷 RGOS 交换机

先确认设备角色为交换机，核对设备 ID、型号、RGOS 版本与接口编号。仅能确认品牌时，先取获准的只读版本证据。以下写法有产品线和版本差异，工具只暴露已在对应型号上验证的查询。

## 端口与 VLAN

| 需要回答什么 | 怎样取证 | 决定 |
| --- | --- | --- |
| 查询针对哪一台、哪一个口 | 从版本信息、资产映射、接口概览核实对象。遇到查询不支持时记下拒绝原因，用该版本的手册和已登记的等价查询补证。 | 空白或未识别的字段填“未知”。身份冲突时暂停。 |
| 是固定接入口，还是承载多个 VLAN | 读取单个接口的交换属性。如设备支持，可用 `show interfaces <接口> switchport`，再核对所需 VLAN 是否存在。 | 分别记录管理模式、实际模式（若提供）、Access VLAN 和 Native VLAN。Trunk 的 Native VLAN 与目标编号相同，也不能判为已满足固定接入口要求。[锐捷接口查询表](https://eo-sgp-cos.ruijie.com/background/Document/2023-04-14/e65c90bdd3ca44f095d116fe00e5b208.pdf#page=199) |
| 物理接口能否单独操作 | 查聚合摘要并匹配成员，型号支持时可用 `show aggregatePort summary`。核对设备实际显示的聚合名、成员和工作模式。 | 属于 AggregatePort 的物理口即使显示 connected，也须按聚合关系判断。工单只覆盖普通终端口时暂停写入。[锐捷交换机实施手册，聚合示例](https://community.ruijie.com/data/attachment/forum/202305/10/105007a0dvtocqd0dow0md.pdf#page=162) |

接口缩写与全名的换算交给本型号的适配器。查询 MAC 时同时限定 VLAN、条目类型和采样时间。结果落在聚合或上联，就记录学习方向，并指出尚未确认终端接入口。

## 单终端口的处理

1. 先核对终端用途、固定 access 模式、无聚合、当前有效 VLAN、目标 VLAN 已存在且业务获准。运行值正确时跳过写端口，继续核对工单指定的业务和下次启动状态。全部验收条件已满足且本单不需写入时，才返回“无需变更”。上联或继承关系不明时先核实。
2. 仅拟案时，给出单端口 access VLAN 的差异及恢复旧值的方法。锐捷手册示例使用 `switchport access vlan <编号>`。无需顺带转换接口模式或修改 trunk 允许列表。[锐捷访问 VLAN 配置示例](https://www.ruijie.com/en-global/support/documents/slide_58401/)
3. 明确要求执行、确有待写差异却只有查询权限时，输出“暂停”并指出缺少哪项授权。已获匹配授权、型号适配和恢复条件齐备时，按[单端口变更规程](access-vlan.md)执行。回执丢失后只读回查。若平台显式保存且完整日志证明本单未调用保存，可以同时报告“结果未知”和“未保存”。回退被拒且独立回读仍是新值时，按“回退失败”移交。

ALLinPOL 有 RGOS 专用的只读辨识流程，但未声明已在某个具体型号和版本上完成验证。通用执行器可供适配人员参考，小模型使用按设备和参数限定的固定动作。[RGOS 只读 Skill](https://github.com/miaolink/allinpol-skills/blob/main/skills/24-ruijie-rgos-baseline/SKILL.md) · [社区锐捷执行器](https://github.com/HaoNan-0331/network-device-automation/blob/main/scripts/ruijie_executor.py)
