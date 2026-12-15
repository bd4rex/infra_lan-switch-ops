# 工作台回归测试

在仓库根目录运行。需要 Python 3.12、Node.js 22 或更新的 LTS 版，运行时不下载依赖。全套测试使用 Linux 文件锁及权限检查。Windows 可在已安装 Ubuntu 和 Python 的 WSL 环境下运行，入口会自动把路径换成 WSL 格式，并使用 Windows 上的 Node.js。

```sh
python3 -B ops-server/tests/run_all.py
```

在 Windows PowerShell 也可直接输入以下命令。

```powershell
python -B ops-server/tests/run_all.py
```

脚本自动发现 tests 下的 test_*.py 和 *.test.cjs，并执行 web 目录 JavaScript 语法检查。任一套件失败都会返回非零状态。无需登录管理服务器、提供 SNMP 凭据或设置真实设备地址。网络和平台回执均采用离线构造的数据，测试涉及的恢复与 SQLite 写入使用临时目录或内存库。

## 按问题复测

| 复核范围 | 对应用例 |
|---|---|
| 1 完整地址精确命中和历史 IP | locator_accuracy.test.cjs、access_view.test.cjs |
| 2 局部缺测、映射与入库原因 | test_locator_integrity.py、test_quality.py |
| 3 快采、超时、定时窗口 | test_sampling_integrity.py、test_monitor.py、test_quality.py |
| 4 干净目录恢复及运行权限 | test_retention_review.py |
| 5–8 证据时效、归属、管理域、聚合 | test_locator_integrity.py、test_access_review.py、test_provider_evidence.py、locator_accuracy.test.cjs |
| 9–11 AP 设备和端口的证据、PoE 预算 | test_ap_health.py、ap_health_model.test.cjs、power_model.test.cjs |
| 12 时间区间和裁剪 | test_retention_review.py |
| 13 历史快照文件名 | history_paths.test.cjs |
| 14 重复记录选取和歧义回滚 | test_retention_review.py、test_reliability.py |
| 采集质量与链路变化 | test_quality.py、quality_view.test.cjs |
| 物理与逻辑路径、STP、路由与接口 | test_path_evidence.py、test_paths_integration.py、paths_model.test.cjs |
| 策略有效期、冲突、协议和单向范围 | test_path_policy.py、paths_model.test.cjs |
| AP 报告计数、排序与筛选 | ap_check.test.cjs |

只复测一组时，可在 ops-server 目录执行。

```sh
python3 -B -m unittest discover -s tests -p 'test_quality.py' -v
node --test tests/quality_view.test.cjs
```

## 发布后验收

- 对比终端定位页的完整 IP、相似 IP 及历史线索，明确检查没有其他设备被自动代选。
- 检查 api/quality?hours=2、24、168 对应的时间范围，核对最近各来源的接收量与采集时间。按设备查看错误，区分缺测、跳过和已确认断开。
- 在隔离目录以服务账号执行恢复和运行权限检查，见 [可靠性手册](../RELIABILITY.md)。nginx 路由还需在部署主机验证实际配置。
- 现网验证不主动切断端口和 AP。反复中断、重启、冲突以及历史区间边界采用合成样本。定时任务是否避开现场忙时仍应对照上线后的实测回执。
