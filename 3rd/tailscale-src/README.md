# Tailscale Android 7 自编译版（minSdk 24）

本目录保存一份**为 Android 7（API 24/25）设备定制编译的 Tailscale Android 客户端**源码、工具产物与构建记录。

## 1. 为什么自编译

- 现场有两台 Android 7 的 rockchip 设备（`100.73.19.98`、`100.65.72.126`），官方 Tailscale Android 从 1.84 起 `minSdk = 26`（Android 8.0+），无法安装。
- 解决这些设备经美国 `DERP(lax)` 中继、延迟 350~800ms 的问题，需要客户端版本 **≥ 1.86** 才能使用在阿里云生产机上已部署的 **Peer Relay**（`8.163.140.176:40000`；旧测试机 `8.148.177.121` 已停用）。
- 因此基于 Tailscale Android **1.104.7** 稳定 tag，把 `minSdk` 从 26 降到 24 后重新编译。

## 2. 目录结构

```
3rd/tailscale-src/
├── README.md                                            本文件
├── android7-compat.patch                               对上游源码的完整改动（可 apply 到干净 tarball）
├── tailscale-android-1.104.7.tar.gz                     源码 tarball（原始下载，未改）
├── tailscale-android7-release.jks                       release 自签名 keystore（口令见 §6）
├── android-release-aligned.apk                          release 签名前的 zipalign 中间产物（**未签名，不能安装/上架**）
├── tailscale-android7-debug.apk                        debug 最终产物（服务端测试版分发用这个）
├── tailscale-android7-release.apk                       release 最终签名产物（服务端分发用这个）
├── tailscale-android7-release.apk.idsig                 release APK 的 APK Signature Scheme v2 校验文件
└── tailscale-android-1.104.7-tfb3b9b296-g226f029a3/    源码根目录（下文记作 <SRC>，**本地工作目录，不入库**）
    ├── Makefile / go.mod / version-ldflags.sh / build-tags.sh
    ├── tailscale.version                                手写版本属性文件（见 §4）
    └── android/
        ├── build.gradle.kts                             改过 minSdk
        ├── local.properties                             指向本机 Android SDK
        └── libs/libtailscale.aar                        已编好的 Go 层 AAR（38MB，可复用）
```

> **入库策略**：源码树解压后约 **1.2GB**（其中 `android/build/` 是 Gradle 产物），两个 APK 各 100MB+，
> 都不适合进 Git。因此仓库里只保留：上游 tarball、`android7-compat.patch`（全部改动）、
> keystore、`.idsig` 校验文件与本 README。需要重新构建时按 §3 解压 tarball → `git apply android7-compat.patch` → 按 §6 编译。
> 大体积产物（APK）由服务端 `datas/screen/apks/` 分发，`.gitignore` 已排除。

上游自带的说明在 `<SRC>/README.md`，本文件只记录**本项目相关的修改与构建要点**。

最终交付的 APK（仓库内外各一份，内容相同）：

- `E:\Code\tailscale-android7-debug.apk`（114MB，debug 签名；旧版）
- `E:\Code\tailscale-android7-release.apk`（101MB，自签名 release；旧版）
- 本目录 `tailscale-android7-debug.apk`（2026-11-30 21:07 同批修复（API 26 守卫 + java.time 脱糖）后重编，md5 `08bcf39ebf977714eaedf9a83385f251`）
- 本目录 `tailscale-android7-release.apk`（2026-11-30 20:51 修复 Android 7 闪退 + java.time 脱糖后重编，md5 `a0a329b2dc30c2c1a63bbb471f480096`，历史版本备份为 `.bak-pre-api26fix` / `.bak-pre-desugar`）

**分发铁律**：服务端 `datas/screen/apks/tailscale-release.apk` 必须是上面的**已签名** release 文件，绝不能传 `android-release-aligned.apk`（那是签名前中间产物，装到 Android 7 会报「应用未安装。该软件包似乎已损坏。」）。2026-11-30 曾误传中间产物，已修正。

## 3. 源码版本与来源

| 项 | 值 |
|---|---|
| 版本 | Tailscale Android `1.104.7`（tag `1.104.7-tfb3b9b296-g226f029a3`） |
| 获取方式 | `https://codeload.github.com/tailscale/tailscale-android/tar.gz/refs/tags/1.104.7-tfb3b9b296-g226f029a3` |
| 为何不用 main 分支 | main 要求 Android SDK 37，本机只有 SDK 36；1.104.7 正好匹配本机 SDK 36 + NDK 23.1.7779620 |
| 为何不用更低版本 | Peer Relay 要求客户端 ≥ 1.86，1.104.7 远高于该门槛 |

源码 tarball 解压后没有 `.git`，曾 `git init` 并打同名 tag 供 `mkversion` 使用；若采用 §4 的手写版本文件，则不是必须。

## 4. 对源码做的修改

共改了四组（minSdk、版本文件、SDK 路径、运行期兼容 + core library 脱糖），其余代码与官方 tag 完全一致。

全部改动已导出为 `android7-compat.patch`（相对上游 tag `1.104.7-tfb3b9b296-g226f029a3`），
在干净 tarball 解压目录里 `git apply android7-compat.patch` 即可复现下述修改。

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

### 4.4 Android 7 运行期兼容性守卫（2026-11-30 追加）

只降 `minSdk` 只能让包装上，官方代码仍有无条件的 API 26+ 调用，Android 7 真机启动即闪退：

```
java.lang.NoClassDefFoundError: Failed resolution of: Landroid/app/NotificationChannel;
  at com.tailscale.ipn.UninitializedApp.createNotificationChannel(...)
  at com.tailscale.ipn.App.onCreate(...)
```

因此又改了两处：

- `android/src/main/java/com/tailscale/ipn/App.kt`
  - `createNotificationChannel()`：先初始化 `NotificationManagerCompat`，再用 `Build.VERSION.SDK_INT >= Build.VERSION_CODES.O` 包住 `NotificationChannel` 的构造与 `createNotificationChannel()`。
  - `startForegroundForLogin()`：`startForegroundService(intent)` → `ContextCompat.startForegroundService(this, intent)`。
  - `startVPN()`：`PendingIntent.getForegroundService()`（API 26+）在 API < 26 时回退到 `PendingIntent.getService()`。
- `android/src/main/java/com/tailscale/ipn/StartVPNWorker.java`
  - `new Notification.Builder(app, channelId)`（两参构造是 API 26+）→ `new NotificationCompat.Builder(app, channelId)`。

### 4.5 开启 core library desugaring（java.time）

登录后再次闪退的第二个根因：

```
java.lang.NoClassDefFoundError: Failed resolution of: Ljava/time/Duration;
  at com.tailscale.ipn.ui.viewModel.MainViewModel$5$1.emit(...)
```

`java.time.*` 是 API 26+ 的标准库，Android 7 上没有。官方工程因为 `minSdk = 26` 从来不需要脱糖，我们把 minSdk 降到 24 后就必须开：

`<SRC>/android/build.gradle.kts`：

```diff
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_17
    targetCompatibility = JavaVersion.VERSION_17
+   // Android 7 (API 24/25) has no java.time; desugar it so the app can run there.
+   isCoreLibraryDesugaringEnabled = true
  }

  dependencies {
+   // Core library desugaring: provides java.time (and friends) on API < 26.
+   coreLibraryDesugaring(libs.desugar.jdk.libs)
```

`<SRC>/android/gradle/libs.versions.toml`：

```toml
+desugar-jdk-libs = "2.1.5"
+desugar-jdk-libs = { module = "com.android.tools:desugar_jdk_libs", version.ref = "desugar-jdk-libs" }
```

开启后 Gradle 会多跑 `l8DexDesugarLibRelease` 任务，APK 变成 multidex（4 个 dex），体积略增。

修复后已在 `192.168.31.5`（Android 7.1.2 / API 25）真机验证：登录状态下重启应用不再闪退，VPN 隧道正常建立（`tunnel brought up`、health 由 warming-up 转 ok），并且该节点在 tailnet 里已经改走 **peer-relay `8.163.140.176:40000`**（30~130ms，原来是 DERP(nue) 350~800ms）。仅剩 androidx 对 `WindowInsetsController` 的非致命类探测日志，不影响启动。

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
$FINAL    = "<本目录>\tailscale-android7-release.apk"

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
| release 签名 | v2 + v3（v1 未启用，Android 7 支持 v2），SHA-256 `d98535d7b94fa65ab692e40c041c778e5cb0a7f85a734a0604bdd09410d0c999` |

验证命令：

```powershell
& "E:\Env\Android\SDK\build-tools\36.0.0\aapt.exe" dump badging "E:\Code\tailscale-android7-release.apk"
& "E:\Env\Android\SDK\build-tools\36.0.0\apksigner.bat" verify --print-certs "E:\Code\tailscale-android7-release.apk"
```

## 8. 装机与验证

1. **先卸载设备上已有的 Tailscale**——自编译版签名与官方版、以及 debug/release 两版之间都不同，不卸会装不上。
2. 安装：`adb install <本目录>\tailscale-android7-release.apk`（debug 排查时改用 debug 包）。
   - 走 Home 设置页「Tailscale 安装包」浏览器下载时，先删掉设备里旧的下载文件（尤其 2026-11-30 19:23 前的 `tailscale-release.apk`），避免浏览器缓存/续传拿到未签名的旧包。
3. 打开应用，重新登录 tailnet 账号。
4. 在本机验证链路：

```powershell
tailscale ping 100.73.19.98
tailscale status | findstr peer-relay
```

期望：`via peer-relay(8.163.140.176:40000...)`，延迟从 350ms 降到几十毫秒。若生效，Tailscale ACL 里自建 DERP 的 `930` 区域可保持删除。

## 9. 已知风险

- **启动 + 登录 + Peer Relay 均已真机验证**（Android 7.1.2 设备 `192.168.31.5` / 节点 `rk3288` 100.77.101.61，2026-11-30 20:58）：隧道建立成功，tailnet 里已走 peer-relay `8.163.140.176:40000`。仍需注意：降 minSdk 后若再遇到个别 API 26+ 调用，日志里会直接抛 `NoClassDefFoundError`，按同样方式加守卫即可。
- 自编译版签名与官方不同，官方不提供支持；应用内更新不会来自 Play 商店。
- `100.73.19.98` 不在身边，如需重连/更新仍要现场操作一次。

## 10. 踩坑记录（Windows 环境）

1. PowerShell `Expand-Archive` 解压大 zip 不完整（Go 标准库只剩 7 个目录）——改用 Python `zipfile.extractall`。
2. Windows 无 `make` / `docker` / `zip`——手工复现 Makefile 步骤；`zipalign`/`apksigner` 用 Android build-tools 自带工具。
3. 原生 `gomobile.exe` 读 Windows 格式 PATH，Git Bash 的 `export PATH=...:...` 无效——必须在 PowerShell 里设置 PATH。
4. Go build 缓存 `Access is denied`（并发写冲突）——`GOFLAGS=-p=1` + 全新 GOCACHE，并先单独跑通 `go mod tidy`。
5. Gradle 要求 JDK 21，且首次下载 Gradle 9.6.0 + Maven 依赖很慢——整条构建链首次约 40 分钟。
6. `mkversion` 在 Windows 上卡住——直接手写 `tailscale.version`。
