# BioInfoBuddy 环境启动器

网页的“在终端安装”打开 `bioinfobuddy://install/<id>`，由用户安装的启动器接收，并在本机终端执行对应环境的安装。

## 使用

1. 在“环境配置”下载对应系统的启动器并解压。
2. macOS 打开 `BioInfoBuddy Launcher.app`；Windows 双击 `install.cmd`。
3. 回到网页，点击环境卡片的“在终端安装”。终端显示安装结果和进入环境的命令。

macOS 需要 Apple Silicon、macOS 13 或更高版本；Windows 需要 x86-64。

## 实现

`catalog.json` 是两平台共享的安装清单。四组环境由 V1.0 的原始配置整理，两个案例依赖来自现有复现包。R 保留 4.4.3，Windows Scanpy 保留 1.12.1。

普通 macOS 空间转录组环境使用 conda-forge 和 Bioconda。新建环境从 `locks/spatial-osx-arm64.explicit.txt` 安装，逐包指定下载地址和 SHA-256。更新已有环境时，启动器使用同一份锁生成的渠道、版本和构建约束，使 Conda 可以检查与已有软件包的兼容性。

升级这套依赖时，在 Apple Silicon 的临时 prefix 中读取 `spatial-macos` 清单的包名和渠道，以 `CONDA_OVERRIDE_OSX=13.0` 和严格渠道优先级先运行 `conda create --dry-run`，再实际创建环境。运行 Scanpy 归一化、Squidpy 空间邻接图并导入 Scanorama 后，用 `conda list --prefix <prefix> --explicit --sha256` 重新导出锁。构建 macOS 启动器后，检查新建环境和修复缺包的已有环境两个入口，再从新版启动器 ZIP 打包桌面客户端。

启动器复用已有 Conda，或从官方地址下载固定版本 Miniconda 并校验 SHA-256。环境使用应用专属 prefix，软件源通过每条命令传入。安装请求串行执行；安装成功后输出激活命令，失败保留终端错误信息。

协议接收器只接受清单内的本平台 ID。安装包携带清单与执行器，网页传入环境 ID。

## 构建与验证

```sh
python3 native/environment-launcher/macos/build.py
python3 native/environment-launcher/macos/test.py
python3 native/environment-launcher/windows/build.py
npm run test:launcher
```

macOS 构建需要 Xcode Command Line Tools。产物写入 `web/public/resources/launcher/`。Windows 脚本测试位于 `windows/tests.ps1`，独立 CI 在 Windows PowerShell 5.1 和 PowerShell 7 中执行。

macOS 当前产物采用 ad-hoc 签名。正式分发需要 Developer ID 签名与 Apple 公证；当前包的首次打开步骤见包内安装说明。
