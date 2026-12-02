# 跨仪器轮廓量值的交叠对照与放行

合成台阶片无医疗用途。古旧探头 avg 两槽一组，新探头 raw 独立上报。block 给出中央和边缘各自的可传递界。mark 是公共尺规的设备读入版本，重复 mark 的偏差共享。profile 报告不是仓库收件。区间均闭合，物理时间窗口半开。 每槽终验要求对测量误差可能值全域成立。E v2 的独立误差界为 [-1,1]。F2 的反装颠倒槽编号。

资料目录 inputs 包含 case.json。资料入口只检查文件和 JSON 外层格式。

## 本地运行

使用 Node.js 22 和 npm 安装锁定环境、检查资料并运行测试。

```sh
npm ci --ignore-scripts --no-audit --no-fund
node inspect-inputs.mjs
npm test
```

可向检查入口传入另一个资料目录。输出包含相对文件名及字节数，错误会附上文件名。
