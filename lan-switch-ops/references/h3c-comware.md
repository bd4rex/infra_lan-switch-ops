# H3C Comware 交换机

适用于资产与查询结果都指向 Comware 交换机的工单。先记录型号、软件版本、设备 ID 和接口全名。以 S6520X 为例，先对照该系列及对应软件版本的手册，再选取端口查询。机框、堆叠或 IRF 环境还要核对接口所在成员和槽位。H3C 无线控制器应按其产品线另行选用规程。

## 只读查询与判读

下列命令是适配人员查手册时的起点。模型从已登记的固定操作获取字段，示例中的尖括号表示工单参数。

| 工单目标 | 查询依据 | 记录与判断 |
| --- | --- | --- |
| 识别平台与接口 | 已登记的版本查询，如 `display version`。接口概览可用 `display interface brief`，详细状态按适配器查询指定口。 | 记录平台、版本、完整接口名。区分管理关闭、物理状态和协议状态。只给概览时，将未采集的详细计数标为未知。 |
| 判断物理口是否属于聚合 | 在支持的版本按成员口查询 `display link-aggregation member-port <接口>`，对照聚合接口的用途。 | 同时记录所属组和成员选择状态。Selected 表示被聚合选中。Unselected 的端口也可能仍属于该组。两者都不能按普通终端口改 VLAN。[S7500E 聚合命令参考](https://www.h3c.com/cn/d_201812/1137316_30005_0.htm) |
| 在指定 VLAN 内定位 MAC | 使用该版本 MAC 表的单地址、单 VLAN 查询，例 `display mac-address <设备格式的MAC> vlan <编号>`。 | 保存条目类型和出接口。动态学习到 Bridge-Aggregation 只定位到逻辑方向。只有下一台在授权范围内才向下追查。静态条目或空结果不能证明终端当前直连或离线。[S7500E-XS MAC 地址表命令](https://www.h3c.com/cn/d_202409/2276855_30005_0.htm) |
| 判断错误是否持续 | 读取同一物理口的同一收发方向和计数项，保留两次采样时间和设备启动或计数器重置记录。 | 同一连续计数周期内才相减。跨重启、清零或不明回绕时，用后一次读数作新基线。单次累计 CRC 不能定位故障部件。 |
| 核实接入口 VLAN | 分别取得指定接口的有效链路类型、接入 VLAN/PVID、聚合归属、原字段来源和 VLAN 存在性。 | Trunk/Hybrid 也可能有 PVID。需取得固定 access 模式和终端用途的独立证据。上联、IRF、聚合成员或多业务 AP 口触发暂停。 |

## 何时能提出变更

读齐上述端口证据后，再核对终端获准使用目标 VLAN、上行承载已具备、旧值可恢复。只写拟改字段及旧值和新值。官方交换机手册中，已处于 access 模式的端口用 `port access vlan <编号>` 表达该字段。该语法供已匹配版本的适配器生成差异使用。进入执行阶段须遵循[单端口变更规程](access-vlan.md)，回读运行值、从终端验收业务，再按工单处理持久化。[H3C S6520X 系列 VLAN 配置指导](https://www.h3c.com/en/Support/Resource_Center/EN/Home/Switches/00-Public/Configure___Deploy/Configuration_Guides/S6520X-EI_HI_SI_S6520-SI_CG-R65xx/03/202202/1545187_294551_0.htm)

新华三的 Ansible Collection 明确测试过 Comware V7，提供设备信息和端口状态模块。其他大版本或不同机型应另建适配记录。ALLinPOL 的 H3C 技能适合练习辨识版本、采集接口和 VLAN 概况，作者将其标为待现场验证的只读流程。[新华三 Ansible Collection](https://github.com/H3C/h3c_open.comware) · [H3C 只读 Skill](https://github.com/miaolink/allinpol-skills/blob/main/skills/23-h3c-comware-baseline/SKILL.md)
