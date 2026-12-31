# matane

歴史上の人物や、あなたが用意した文章から「人格」をつくり、LINE のようなトークで話せる Android アプリです。

- **からっぽの器**：アプリには人格が入っていません。名前を入れると公開資料を Web で調べて、または日記・チャット履歴などの素材から、人格を蒸留します。蒸留には [huashu-nuwa（女娲）](https://github.com/alchaincyf/nuwa-skill) v2.0.2 を無改変で同梱して使います。
- **端末の中だけ**：つくった人格・素材・会話は端末内に保存され、既定で非公開です。共有機能はありません。
- **自分のアカウントで動く**：推論には同梱の [OpenAI Codex CLI](https://github.com/openai/codex) を使い、利用者が自分の ChatGPT アカウントでログインします。運営側のサーバーはありません。
- **AI 生成の明示**：返答には「（AI生成）」と表示し、本人の発言とは区別します。出典の表示は設定で切り替えられます。

## 動作環境

- Android 7.0 以上、arm64（64bit ARM）端末
- Codex を利用できる ChatGPT アカウント
- 空き容量 約 1GB

## インストール

[Releases](../../releases) から `matane-*.apk` をダウンロードして開きます（提供元不明のアプリのインストールを許可する必要があります）。APK の署名証明書の SHA-256 は次のとおりです。

```
E9:31:73:E9:8B:89:8D:CF:3D:67:6C:78:F6:53:0B:E2:5E:17:81:29:BE:9C:1D:02:2C:28:EE:DB:8F:75:30:D7
```

## つかい方

1. 初回の案内に沿って、ChatGPT アカウントで Codex にログインします。
2. 「人格を作る」から、人物の名前を入れるか、素材を読み込んで人格をつくります（10〜20分ほどかかります）。
3. できた人格とトークします。複数の人格とのグループトークもできます。

## 使ってはいけないこと

- 第三者の権利（著作権・肖像権・名誉・プライバシーなど）を侵害する人格をつくること、またその内容を公開すること。
- 人格の返答を、本人の発言として広めること。

ご本人・権利者の方からの申告は、アプリ内の「ご本人・権利者の方へ」または info@rebuildfactoryz.com で受け付け、確認のうえ対応します。

つらい気持ちが続くときは、アプリ内の相談窓口の案内も参照してください。

## ソースからビルドする

```bash
cd app && npm ci
node scripts/build-council-facade.mjs     # backend をビルドし、端末内サーバーの資産を生成
npx expo prebuild --platform android
cd android && ./gradlew assembleRelease -PreactNativeArchitectures=arm64-v8a
```

ビルド中に Codex CLI・Node.js・Python などを公式配布元から取得し、`app/scripts/*.lock` の SHA-256 で照合します。Linux（arm64 / x86_64）でのビルドを想定しています。

## ライセンス

このリポジトリのソースコードは [MIT](LICENSE) です。同梱する第三者コンポーネントのライセンスと、GPL コンポーネントのソースの入手方法は [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) にあります。

matane は OpenAI・Anthropic・Termux・huashu-nuwa の各プロジェクトとは関係のない、非公式のアプリです。
