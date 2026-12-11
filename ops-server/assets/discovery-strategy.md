# 探测策略与来源关系

管理服务器调度读取，网络设备提供各自端口、VLAN 或控制器范围内的观察。个人电脑、手机与其他终端作为被观察对象。此文件中的 Mermaid 是可编辑文本，Gitea 与 GitHub 可直接渲染。

```mermaid
flowchart TB
    server["管理服务器"]
    base["基础巡检 · 每 10 分钟"]
    relation["关系发现 · 每小时 04、34 分"]
    round["本次 90 台取数 · 分批与窗口让行"]
    providers["Netdisco 与 LibreNMS"]
    sw["交换机 · IF-MIB / LLDP / MAC 表"]
    gateway["三层网关 · ARP / NDP 邻居"]
    ac["AC / AP · 注册与无线关联"]
    other["DHCP / 准入 / 业务平台"]
    observations["带来源、范围与时间的观察记录"]
    identity["地址身份 · 登记或待识别"]
    location["交换机端口 · 互联、共享或接入线索"]
    server --> base
    server --> relation
    server --> round
    round --> providers
    providers -->|"SNMP 查询"| sw
    providers -->|"SNMP 查询"| gateway
    server -.->|"按平台权限接入"| ac
    server -.->|"只读接口或导出"| other
    sw --> observations
    gateway --> observations
    ac -.-> observations
    other -.-> observations
    observations --> identity
    observations --> location
```

实线表示现有采集链路，虚线表示可进一步接入的来源。当前扩展采集读取 IPv4 ARP；IPv6 NDP 按设备支持情况另接入。基础巡检、关系发现与平台采集分别使用自己的调度、锁和发布文件。

## 协议从谁发起、覆盖谁

| 协议或方法 | 发起方与证据源 | 能覆盖的对象 | 结果和边界 |
| --- | --- | --- | --- |
| SNMP 系统组、IF-MIB | 服务器查询设备的 SNMP 代理 | 受管交换机、路由器、AC、兼容打印与电源设备 | 设备身份、接口和自身应答时间。完整覆盖取决于代理能力与权限 |
| LLDP | 交换机、路由器、部分 AP 或话机发送通告，服务器读取邻居表 | 接口相邻的网络设备、支持 LLDP 的终端 | 本端和远端端口。机箱与端口在两端同窗对应时可互证 |
| MAC 转发表 | 交换机从收到的帧学习源 MAC，服务器按 VLAN/FDB 读表 | 有线终端、AP 管理口、部分本地转发的无线端 | 学习方向。桥端口需映射到 ifIndex 和接口名，聚合、互联、共享方向分别标注 |
| ARP 缓存 | 网关维护 IPv4 与 MAC 映射，服务器读取 | 近期与网关通信的 IPv4 设备 | 地址关联和可见范围。缓存有老化、静态项及自身接口 |
| 本地 ARP / NDP | 同 VLAN 的网关、授权探针发起查询或接收可见报文 | 相应链路上的 IPv4 / IPv6 设备 | 地址活动。跨路由需要相应网段的观察点 |
| AC 的 AP 与关联表 | 服务器向无线控制器取证，AP 和终端在无线侧注册、关联 | AP、无线电脑、手机、平板及无线外设 | 逻辑关联。集中转发场景下应结合 AC 数据定位 |
| PoE 状态 | 交换机检测端口受电设备，服务器读取供电侧 MIB | AP、话机、摄像机等兼容受电设备 | 哪个端口正在供电。具体设备类别需另取证 |
| SNMP Trap / Syslog | 配置过上报的交换机、网关或控制器主动发事件 | 设备、接口以及设备支持报告的终端事件 | 变化线索。核对事件发生时间、来源和端口 |
| DHCPv4 租约 | 客户端正常取址，服务器查询权威 DHCP/IPAM | 使用该 DHCP 服务的设备 | 地址分配与租期。中继携带 Option 82 时可补接入线索 |
| 802.1X / MAB、RADIUS 记账 | 接入交换机、AP 或 AC 向认证服务发送请求、会话信息 | 参与认证的终端或 MAC 身份 | 用户或 MAC 会话及接入信息，按实际回执字段判断 |
| ICMP Echo | 服务器、网关或受管探针查询指定地址 | 允许响应的 IP 设备 | 从该观察源的可达性，无响应时需其他证据 |
| mDNS / DNS-SD | 专用探针或服务平台查询，服务方也可通告 | 打印、投屏等启用服务发现的对象 | 服务实例，一台设备可通告多个服务 |
| ONVIF / WS-Discovery | 视频平台、NVR 或受管探针发起 | 支持并启用发现的摄像机、编码器 | 服务端点与能力，受发现域限制 |
| 业务平台 API / 导出 | 服务器读取视频、门禁、广播、打印或供电平台 | 平台管理的设备、通道、队列 | 以对应平台的登记粒度计数 |
| 虚拟化 API | 服务器读取虚拟化平台 | 宿主机、虚拟机、虚拟网卡 | 平台承载关系与采样时刻的状态 |

## 地址出现以后怎样定位

```mermaid
flowchart LR
    heard["网关或平台见到 IP / MAC"] --> scope["对齐管理域、VLAN 和时间"]
    scope --> learned["交换机 FDB 的桥端口映射到接口"]
    learned --> trunk["互联 / 聚合 / 同口多设备"]
    learned --> edge["接入层单地址方向"]
    trunk --> path["记录转发观察点与下一跳"]
    edge --> confirm["查双端 LLDP 或现场布线"]
    confirm --> verified["满足证据条件后确认直连"]
```

原理上的适用范围与实际采样覆盖分开记录。未知 VLAN、重复地址、多个候选口、旧回执或部分取表失败时，在结果里保留缺口。两套平台读取同一交换机得到相同记录可以互相核对读表结果。

详细来源规则见[设备关系](../RELATIONSHIPS.md)与[开源来源接入](../PROVIDERS.md)。[旧版 PNG](discovery-strategy.png)保留作离线参考。

协议参考包括 [Q-BRIDGE-MIB](https://datatracker.ietf.org/doc/html/rfc4363)、[ARP](https://datatracker.ietf.org/doc/html/rfc826)、[IPv6 邻居发现](https://datatracker.ietf.org/doc/html/rfc4861)、[DHCP Option 82](https://datatracker.ietf.org/doc/html/rfc3046)、[RADIUS 记账](https://datatracker.ietf.org/doc/html/rfc2866)与 [DNS 服务发现](https://datatracker.ietf.org/doc/html/rfc6763)。
