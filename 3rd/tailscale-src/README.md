# Tailscale Android 7 自编译版（minSdk 24）

本目录保存一份**为 Android 7（API 24/25）设备定制编译的 Tailscale Android 客户端**源码、工具产物与构建记录。

## 1. 为什么自编译

- 现场有两台 Android 7 的 rockchip 设备（`100.73.19.98`、`100.65.72.126`），官方 Tailscale Android 从 1.84 起 `minSdk = 26`（Android 8.0+），无法安装。
- 解决这些设备经美国 `DERP(lax)` 中继、延迟 350~800ms 的问题，需要客户端版本 **≥ 1.86** 才能使用在本机阿里云 ECS 上已部署的 **Peer Relay**（`8.148.177.121:40000`）。
- 因此基于 Tailscale Android **1.104.7** 稳定 tag，把 `minSdk` 从 26 降到 24 后重新编译。

## 2. 目录结构

```
3rd/tailscale-src/
├── README.md                                            本文件
├── tailscale-android-1.104.7.tar.gz                     源码 tarball（原始下载，未改）
├── tailscale-android7-release.jks                       release 自签名 keystore（口令见 §6）
├── android-release-aligned.apk                          release 签名前的 zipalign 中间产物
├── tailscale-android7-release.apk.idsig                 release APK 的 APK Signature Scheme v2 校验文件
└── tailscale-android-1.104.7-tfb3b9b296-g226f029a3/    源码根目录（下文记作 <SRC>）
    ├── Makefile / go.mod / version-ldflags.sh / build-tags.sh
    ├── tailscale.version                                手写版本属性文件（见 §4）
    └── android/
        ├── build.gradle.kts                             改过 minSdk
        ├── local.properties                             指向本机 Android SDK
        └── libs/libtailscale.aar                        已编好的 Go 层 AAR（38MB，可复用）
```

上游自带的说明在 `<SRC>/README.md`，本文件只记录**本项目相关的修改与构建要点**。

最终交付的 APK 放在仓库外：

- `E:\Code\tailscale-android7-debug.apk`（114MB，debug 签名）
- `E:\Code\tailscale-android7-release.apk`（101MB，自签名 release）

## 3. 源码版本与来源

| 项 | 值 |
|---|---|
| 版本 | Tailscale Android `1.104.7`（tag `1.104.7-tfb3b9b296-g226f029a3`） |
| 获取方式 | `https://codeload.github.com/tailscale/tailscale-android/tar.gz/refs/tags/1.104.7-tfb3b9b296-g226f029a3` |
| 为何不用 main 分支 | main 要求 Android SDK 37，本机只有 SDK 36；1.104.7 正好匹配本机 SDK 36 + NDK 23.1.7779620 |
| 为何不用更低版本 | Peer Relay 要求客户端 ≥ 1.86，1.104.7 远高于该门槛 |

源码 tarball 解压后没有 `.git`，曾 `git init` 并打同名 tag 供 `mkversion` 使用；若采用 §4 的手写版本文件，则不是必须。

## 4. 对源码做的修改

只改了三处，其余代码与官方 tag 完全一致。

### 4.1 降低 minSdk（核心改动）

`<SRC>/android/build.gradle.kts` 第 25 行：

```diff
-    minSdk = 26
+    minSdk = 24
```

`<SRC>/Makefile` 第 226 行（gomobile 绑定的 Android API 级别，必须与 Gradle 一致）：

```diff
-	$(GOBIN)/gomobile bind -target android -androidapi 26 \
+	$(GOBIN)/gomobile bind -target android -androidapi 24 \
```

> 本机没有 `make`，实际构建时手工执行了等价命令（见 §6.2），其中同样使用 `-androidapi 24`。

### 4.2 手写版本属性文件

`<SRC>/tailscale.version`（`mkversion` 在 Windows 上卡住，直接手写；`version-ldflags.sh` 与 Gradle 都读它）：

```properties
VERSION_LONG="1.104.7-tfb3b9b296-g226f029a3"
VERSION_SHORT="1.104.7"
VERSION_GIT_HASH="tfb3b9b296"
VERSION_EXTRA_HASH=""
```

### 4.3 指定 Android SDK 路径

`<SRC>/android/local.properties`：

```properties
sdk.dir=E\:\\Env\\Android\\SDK
```

## 5. 编译环境

全部工具链位于 `E:\Env\`，与源码分离，便于重装系统后复用。

| 组件 | 版本 | 路径 |
|---|---|---|
| Go | 1.27.4 | `E:\Env\go` |
| JDK (Temurin) | 21.0.13.1 | `E:\Env\jdk-21.0.13.1+2` |
| Android SDK | platform 36 / build-tools 36.0.0 | `E:\Env\Android\SDK` |
| Android NDK | 23.1.7779620 | `E:\Env\Android\SDK\ndk\23.1.7779620` |
| Go 构建缓存 | 独立目录（避并发冲突） | `E:\Env\gocache-ts2`、`E:\Env\gomodcache-ts` |
| Gradle | 9.6.0（wrapper 自动下载） | `C:\Users\hdw67\.gradle\wrapper\dists` |

关键点：**Gradle daemon 强制要求 JDK 21**（见 `<SRC>/android/gradle/gradle-daemon-jvm.properties` 的 `toolchainVersion=21`），用系统自带 JDK 19 会失败。GOPROXY 用国内镜像 `https://goproxy.cn,direct`。

## 6. 完整编译命令（Windows / PowerShell）

以下命令均在 PowerShell 中执行，`<SRC>` 替换为源码根目录绝对路径。若 `<SRC>/android/libs/libtailscale.aar` 已存在，可跳过 §6.1、§6.2（最耗时的 Go 交叉编译，首次约 20 分钟）。

### 6.1 安装 gomobile / gobind

```powershell
Push-Location "<SRC>"
$env:PATH = "E:\Env\go\bin;<SRC>\android\build\go\bin;" + $env:PATH
$env:GOTOOLCHAIN = "local"
$env:GOPROXY = "https://goproxy.cn,direct"
$env:TOOLCHAINDIR = "E:/Env/go"
$env:TOOLCHAIN_DIR = "E:/Env/go"
$env:GOBIN = "<SRC>\android\build\go\bin"
New-Item -ItemType Directory -Force -Path $env:GOBIN | Out-Null

go install golang.org/x/mobile/cmd/gomobile
go install golang.org/x/mobile/cmd/gobind
```

`gobind` 必须与 `gomobile.exe` 在同一目录，否则 bind 阶段报找不到 gobind。

### 6.2 gomobile bind 生成 Go 层 AAR

```powershell
$env:GOFLAGS = "-p=1"          # 关键：单线程，避免 Windows 上 go build 缓存并发 Access denied
$env:GOCACHE = "E:\Env\gocache-ts2"
$env:GOMODCACHE = "E:\Env\gomodcache-ts"
$env:ANDROID_HOME = "E:\Env\Android\SDK"
$env:ANDROID_SDK_ROOT = "E:\Env\Android\SDK"
$env:ANDROID_NDK_ROOT = "E:\Env\Android\SDK\ndk\23.1.7779620"

$ldflags = '-linkmode=external -extldflags=-Wl,-z,max-page-size=16384 ' +
           '-X tailscale.com/version.longStamp=1.104.7-tfb3b9b296-g226f029a3 ' +
           '-X tailscale.com/version.shortStamp=1.104.7 ' +
           '-X tailscale.com/version.gitCommitStamp=tfb3b9b296 ' +
           '-X tailscale.com/version.extraGitCommitStamp='

& "<SRC>\android\build\go\bin\gomobile.exe" bind `
  -target android -androidapi 24 `
  -tags "not_tailscale_go ts_omit_cachenetmap" `
  -ldflags $ldflags `
  -o "<SRC>\android\libs\libtailscale_unstripped.aar" `
  ./libtailscale
```

- `not_tailscale_go`：因为用的是标准 Go 而非 Tailscale 定制工具链（`TOOLCHAIN_DIR` 已设置）。
- `ts_omit_cachenetmap`：沿用 Makefile 默认构建标签。
- 若 `go mod tidy` 阶段报 `Access is denied`，先单独执行一次 `go mod tidy`（配合全新 GOCACHE 与 `-p=1`），成功后再 bind。

### 6.3 strip 四个 ABI 的 so 并重打包 AAR

Windows 无 `zip`，用 Python + NDK 的 `llvm-objcopy`（在 `<SRC>` 下执行）：

```bash
python -c "
import zipfile, subprocess, os, shutil
src='android/libs/libtailscale_unstripped.aar'
dst='android/libs/libtailscale.aar'
objcopy=r'E:/Env/Android/SDK/ndk/23.1.7779620/toolchains/llvm/prebuilt/windows-x86_64/bin/llvm-objcopy.exe'
tmp='temp_aar'
if os.path.exists(tmp): shutil.rmtree(tmp)
os.makedirs(tmp)
zipfile.ZipFile(src).extractall(tmp)
for root,dirs,files in os.walk(tmp):
    for f in files:
        if f=='libgojni.so':
            so=os.path.join(root,f)
            subprocess.run([objcopy,'--strip-debug',so,so+'.stripped'],check=True)
            os.replace(so+'.stripped',so)
if os.path.exists(dst): os.remove(dst)
with zipfile.ZipFile(dst,'w',zipfile.ZIP_DEFLATED) as out:
    for root,dirs,files in os.walk(tmp):
        for f in files:
            full=os.path.join(root,f)
            out.write(full, os.path.relpath(full,tmp).replace(os.sep,'/'))
shutil.rmtree(tmp)
print('AAR ready')
"
```

### 6.4 Gradle 编译 APK

debug（约 10 分钟）：

```powershell
Push-Location "<SRC>\android"
$env:JAVA_HOME = "E:\Env\jdk-21.0.13.1+2"
$env:PATH = "$env:JAVA_HOME\bin;" + $env:PATH
$env:ANDROID_HOME = "E:\Env\Android\SDK"
$env:ANDROID_SDK_ROOT = "E:\Env\Android\SDK"
.\gradlew.bat assembleDebug --no-daemon
```

release（含 R8 混淆 + 资源压缩，约 12 分钟）：

```powershell
.\gradlew.bat assembleRelease --no-daemon
```

产物：

- `<SRC>\android\build\outputs\apk\debug\android-debug.apk`（已用 debug key 签名，可直接装）
- `<SRC>\android\build\outputs\apk\release\android-release-unsigned.apk`（**未签名**，需走 §6.5）

### 6.5 release 签名

release 的 `buildTypes` 没有配置 `signingConfig`，Gradle 只产出未签名包，需手工 zipalign + apksigner。keystore 位于本目录 `tailscale-android7-release.jks`，alias `tailscale7`，store/key 口令均为 `tailscale7`（自签名测试用，非官方密钥）。

```powershell
$SDK = "E:\Env\Android\SDK\build-tools\36.0.0"
$KS  = "<本目录>\tailscale-android7-release.jks"
$UNSIGNED = "<SRC>\android\build\outputs\apk\release\android-release-unsigned.apk"
$ALIGNED  = "<本目录>\android-release-aligned.apk"
$FINAL    = "E:\Code\tailscale-android7-release.apk"

& "$SDK\zipalign.exe" -f -p 4 $UNSIGNED $ALIGNED
& "$SDK\apksigner.bat" sign `
    --ks $KS --ks-key-alias tailscale7 `
    --ks-pass pass:tailscale7 --key-pass pass:tailscale7 `
    --v1-signing-enabled true --v2-signing-enabled true `
    --out $FINAL $ALIGNED
```

## 7. 产物与验证

两个 APK 均通过以下检查：

| 检查项 | 值 |
|---|---|
| 包名 | `com.tailscale.ipn` |
| minSdk | `24`（Android 7.0） |
| targetSdk | 36 |
| versionName | `1.104.7-tfb3b9b296-g226f029a3` |
| ABI | arm64-v8a / armeabi-v7a / x86 / x86_64 |
| release 签名 | v1 + v2，SHA-256 `d98535d7b94fa65ab692e40c041c778e5cb0a7f85a734a0604bdd09410d0c999` |

验证命令：

```powershell
& "E:\Env\Android\SDK\build-tools\36.0.0\aapt.exe" dump badging "E:\Code\tailscale-android7-release.apk"
& "E:\Env\Android\SDK\build-tools\36.0.0\apksigner.bat" verify --print-certs "E:\Code\tailscale-android7-release.apk"
```

## 8. 装机与验证

1. **先卸载设备上已有的 Tailscale**——自编译版签名与官方版、以及 debug/release 两版之间都不同，不卸会装不上。
2. 安装：`adb install E:\Code\tailscale-android7-release.apk`（debug 排查时改用 debug 包）。
3. 打开应用，重新登录 tailnet 账号。
4. 在本机验证链路：

```powershell
tailscale ping 100.73.19.98
tailscale status | findstr peer-relay
```

期望：`via peer-relay(8.148.177.121:40000...)`，延迟从 350ms 降到几十毫秒。若生效，Tailscale ACL 里自建 DERP 的 `930` 区域可保持删除。

## 9. 已知风险

- **尚未真机验证**。编译与静态检查均通过，但 Android 7 上能否正常建立 VPN 隧道、Peer Relay 是否生效，需装机确认；降低 minSdk 后个别 API 26+ 调用理论上可能出问题。
- 自编译版签名与官方不同，官方不提供支持；应用内更新不会来自 Play 商店。
- `100.73.19.98` 不在身边，如需重连/更新仍要现场操作一次。

## 10. 踩坑记录（Windows 环境）

1. PowerShell `Expand-Archive` 解压大 zip 不完整（Go 标准库只剩 7 个目录）——改用 Python `zipfile.extractall`。
2. Windows 无 `make` / `docker` / `zip`——手工复现 Makefile 步骤；`zipalign`/`apksigner` 用 Android build-tools 自带工具。
3. 原生 `gomobile.exe` 读 Windows 格式 PATH，Git Bash 的 `export PATH=...:...` 无效——必须在 PowerShell 里设置 PATH。
4. Go build 缓存 `Access is denied`（并发写冲突）——`GOFLAGS=-p=1` + 全新 GOCACHE，并先单独跑通 `go mod tidy`。
5. Gradle 要求 JDK 21，且首次下载 Gradle 9.6.0 + Maven 依赖很慢——整条构建链首次约 40 分钟。
6. `mkversion` 在 Windows 上卡住——直接手写 `tailscale.version`。
