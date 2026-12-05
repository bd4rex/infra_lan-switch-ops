# Aruba 7210 无线控制器（ArubaOS 8.x）

处理 AP 登记、在线状态、终端关联和无线业务的只读核验。先核实型号、当前 ArubaOS 大版本和部署角色。单机时记录本机，分层管理时记录查询来自 Mobility Conductor 还是具体受管控制器，以及目标 AP 的归属。本页不适用于 AOS-CX 交换机或 Central / AOS 10 工作流。

## 从问题选查询

| 工单问题 | 采集与比对 | 能够确认的结论 |
| --- | --- | --- |
| AP 是否登记、现在是否在线 | `show ap database` 可按组、状态或 local 等条件过滤。记录 AP 代号、归属、状态、采样时间和过滤条件。需要核对活动集合时，从正确的节点查询 `show ap active`。 | 查询命中时引用实际状态。数据库中保留的 Down 记录说明该次状态。只查 local 得到空表，结论仅限该节点和过滤范围。[AP 数据库](https://arubanetworking.hpe.com/techdocs/CLI-Bank/Content/aos8/sh-ap-database.htm) · [活动 AP 表](https://arubanetworking.hpe.com/techdocs/CLI-Bank/Content/aos8/sh-ap-active.htm) |
| 指定终端是否关联到某 AP | 由连接器将工单终端代号映射到可信 MAC，在获准且支持的命令上下文用 `show ap association client-mac <目标MAC>` 做设备端筛选。回执给该终端代号、实际 AP、assoc 和时间。工单需核实某个已授权 SSID 时可另返回该终端的 SSID 代号。 | 同一终端、目标 AP、所需时段均匹配，且 assoc=y 或经该版本验证的等价字段明确肯定时，才确认当时已关联。assoc=n 表示该记录没有肯定关联，缺字段、字段映射不明或记录过旧时只报告记录和证据缺口。认证、取址和应用另取证。[AOS 8 关联参数与回显示例](https://arubanetworking.hpe.com/techdocs/CLI-Bank/Content/aos8/sh-ap-assoc.htm) |
| 其他流程提交了配置，业务是否恢复 | 若为 Conductor 分层部署，先检查目标受管节点的配置同步状态，再回读 AP/终端状态并核对工单要求的终端业务。 | API 返回成功、受管节点已同步、终端业务通过是不同阶段的证据。记录已确认的阶段，列出仍欠的核验。[HPE AOS 8 监控与同步说明](https://developer.arubanetworks.com/aos8/docs/monitoring) |

遇到同名、归属不清或跨节点查询时，用工单对象标识和节点重新核对。只读授权局限于当前节点时，可索取目标节点的脱敏快照。控制器可达或某台 AP 在线，都不足以推断全部终端业务正常。

单终端授权同时约束**采集范围**。按 AP 名查询会取回该 AP 上其他终端的标识，之后在脚本中过滤或遮盖输出也已超出范围。如果当前版本、节点或连接器无法按目标终端筛选，或缺少可信的代号映射，暂停本次关联查询，索取仅含目标终端的合规快照或使用已验证的单终端查询。只有工单明确允许读取该 AP 的完整关联表时，才可按 AP 查询。查询被拒或字段缺失不能当作终端离线的证据。

## 返回与移交

“设备”填工单控制器代号，“接口”填 null。“无线对象”写类型与题给代号，节点、时间和筛选范围写入判断或所引证据。对工单之外的终端身份和地址不作采集或输出。查询结论用“已观察”，只读工单的“保存”填“不涉及”。

如要求移动 AP 组、修改 SSID、改变无线业务 VLAN 或重启 AP，先列受影响对象和已有证据，将该写入动作标为“暂停”，交无线变更负责人。同一工单内已获准的单终端只读排障可以继续。需要接入只读工具时，可参考 HPE 给 AOS 8 提供的 WLAN Ansible Role，并限制连接器暴露的操作。[HPE AOS 8 WLAN Ansible Role](https://developer.arubanetworks.com/aos8/docs/using-aos-wlan-ansible-role)
