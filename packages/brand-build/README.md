# brand-build

把这个仓库里的 T3 Code 打成你自己品牌的安装包。

仓库里的代码不改名。它复制一份，在副本里换掉名字、图标和网址，再用 T3 Code 自己的脚本打包。打完再检查一遍，包里还有 T3 的名字或图标就失败，不会给出安装包。

- [填 `brand.json`](#填-brandjson)
- [打包](#打包)
- [签名](#签名)
- [发布一个版本](#发布一个版本)
- [同步 T3 Code 的新版本](#同步-t3-code-的新版本)
- [已知限制](#已知限制)

## 填 `brand.json`

| 字段              | 内容                                                                                                                                           |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`            | 程序的名字，用户到处都会看到。可以用中文，最多 40 个字                                                                                         |
| `id`              | 小写英文短名，如 `demoagent`。用在链接 `demoagent://`、数据文件夹 `~/.demoagent` 和安装文件夹里。**发布后不要再改**，改了就是另一个程序        |
| `appId`           | 倒过来的域名加产品名，如 `com.example.demoagent`。发布后也不要再改                                                                             |
| `publisher`       | 公司名                                                                                                                                         |
| `version`         | 版本号，每次发布都要比上次大。不能低于 T3 Code 自己的版本号                                                                                    |
| `website`         | 官网，只写到域名                                                                                                                               |
| `help`、`privacy` | 帮助页和隐私政策页                                                                                                                             |
| `service`         | [派活服务](../host-gateway/README.md)的地址，也就是它的 `PUBLIC_URL`。**写死在安装包里，程序只连这一个地址**，换域名要重新打包、让用户重新安装 |
| `downloads`       | 放安装包的网址。程序从这里查更新，也写死在安装包里                                                                                             |
| `icon`            | 方形 PNG，边长至少 1024 像素。圆角会自动加上                                                                                                   |

名字、公司名和网址里都不能有 T3，这是 [T3 的商标规则](../../TRADEMARK.md)。“非官方改版”的声明和 MIT 许可证会自动放进程序里，不要去掉。

现在里面填的都是占位的。其中 `service` 指向本机，打出来的包不用域名和服务器，就能配合[示范聊天](../host-gateway/README.md#先试一遍)在自己电脑上试。发给用户之前要换成你的域名。

## 打包

**在 GitHub 上**（Mac、Windows、Linux 一起打）

1. 改好 `brand.json`，推送。这个文件夹有改动就会自动开始。
2. 第一次用时如果没有开始，到仓库的 **Actions** 页面点一次启用，再推送一次。
3. 每个安装包打好后，会装到一台真的 Mac、Windows、Linux 上，像用户那样走一遍：连接、手机批准、取回文件、关窗口后继续干活、退出。每一步都有截图。
4. 都通过后，在 **Actions → Brand installers → 最新一次** 的最下面下载 `downloads`。文件保留 30 天。

GitHub 的 Mac 机器有时不够用：排队 15 分钟还没轮到，那一步会变成 cancelled。点 **Re-run jobs → Re-run failed jobs** 再来一次就行。

公开仓库用 GitHub 的机器不花钱。私有仓库按分钟收费，Mac 的机器最贵。

**在自己的 Linux 电脑上**（只能打 Linux 包，约 5 分钟）

```bash
vp install
node packages/brand-build/src/bin.ts
```

安装包在 `release/`。需要 Rust、ImageMagick 和 `libsecret-1-dev`。

**再走一遍装好的程序**：`node packages/brand-build/src/tryInstalledApp.ts --app <装好的程序>`。它只在没用过这个程序的账号上运行，免得动到真的数据。

## 签名

没签名的包只适合自己测试：

- Mac 会拦住它。到 **系统设置 → 隐私与安全性**，点**仍要打开**。
- Windows 会弹警告。点**更多信息 → 仍要运行**。开了“智能应用控制”的电脑装不上。

账号办好后，把下面这些填进仓库的 **Settings → Secrets and variables → Actions**，下次打包就会自动签名。**不要写进代码，也不要发到聊天里。** 一个系统的缺一项，那个系统的包就不签名，运行记录里会写明缺哪一项。

| 系统    | 名称                                                        | 内容                                                   |
| ------- | ----------------------------------------------------------- | ------------------------------------------------------ |
| Mac     | `CSC_LINK`                                                  | “Developer ID Application” 证书（`.p12`）的 base64     |
| Mac     | `CSC_KEY_PASSWORD`                                          | 导出这个证书时设的密码                                 |
| Mac     | `APPLE_API_KEY`                                             | App Store Connect 的 API 密钥（`.p8`）文件里的全部文字 |
| Mac     | `APPLE_API_KEY_ID`、`APPLE_API_ISSUER`                      | 同一个页面上的 Key ID 和 Issuer ID                     |
| Windows | `AZURE_TENANT_ID`、`AZURE_CLIENT_ID`、`AZURE_CLIENT_SECRET` | 有签名权限的 Azure 应用                                |
| Windows | `AZURE_TRUSTED_SIGNING_ENDPOINT`                            | 签名账号所在地区的网址                                 |
| Windows | `AZURE_TRUSTED_SIGNING_ACCOUNT_NAME`                        | 签名账号的名字                                         |
| Windows | `AZURE_TRUSTED_SIGNING_CERTIFICATE_PROFILE_NAME`            | 证书配置的名字                                         |
| Windows | `AZURE_TRUSTED_SIGNING_PUBLISHER_NAME`                      | 证书上的公司名，一字不差                               |

Windows 这几项用的是微软的签名服务（Azure Artifact Signing，原名 Trusted Signing）。它只对部分国家和地区的公司开放。用别家的证书要改打包流程。

## 发布一个版本

1. 改大 `version`，推送，等打包完，下载 `downloads`。
2. 把里面的文件都传到 `brand.json` 里 `downloads` 那个网址下，**文件名不要改**。`latest.yml`、`latest-mac.yml`、`latest-linux.yml` 和 `model-manifest.json` 每次同名，别让 CDN 长时间缓存它们。
3. 把派活服务的下载地址换成新文件，新用户才会装到新版本：

   | 环境变量             | 文件                    |
   | -------------------- | ----------------------- |
   | `DOWNLOAD_MAC`       | `…-arm64.dmg`           |
   | `DOWNLOAD_MAC_INTEL` | `…-x64.dmg`，给旧款 Mac |
   | `DOWNLOAD_WINDOWS`   | `…-x64.exe`             |
   | `DOWNLOAD_LINUX`     | `…-amd64.deb`           |

   `APP_SCHEME` 填 `brand.json` 里的 `id`。

已经装好的程序每小时查一次更新，但要用户打开窗口、点一下才会装。窗口一直关着的电脑会停在旧版本，所以改派活服务时要让旧版程序还能用。

`model-manifest.json` 是各家模型的清单。传上去新的，用户不更新程序也能看到新模型。

## 同步 T3 Code 的新版本

合并 T3 Code 的更新后，先在这个文件夹里运行 `vp run test`。大部分名字按规则替换（`src/renaming.ts`），少数地方是逐处改的（`src/sourceEdits.ts`）。T3 改了那些地方，测试会指出是哪个文件，照着改就行。

## 已知限制

- **太旧的系统装不上。** 要 macOS 13、Windows 10，Linux 要 Ubuntu 24.04 或 Debian 13，更新的都行。
- **T3 Connect 和 T3 的手机 App 不在里面**，它们属于 T3。
- **只能在本机干活。** T3 Code 还能连 SSH 远程机器和 Windows 里的 WSL，那需要另外打命令行包，现在没有。
- **“复制对话链接”得到的是你官网下的网址**，在程序里打开没问题，在浏览器里没有这个页面。
- **其他页面是 T3 Code 原来的**，面向程序员。只有安装、连接、登录和批准这条路是给普通用户做的。
