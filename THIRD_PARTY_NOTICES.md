# 第三者コンポーネント / Third-party components

このリポジトリのソースコードは MIT ライセンスです（`LICENSE`）。配布する APK には、次の第三者コンポーネントが含まれます。いずれもビルド時に、ロックファイル（`app/scripts/*.lock`）で版と SHA-256 を固定して取得します。リポジトリ自体にはバイナリを含みません。

The source code in this repository is MIT-licensed. The distributed APK bundles the components below, each fetched at build time and pinned by version and SHA-256 in `app/scripts/*.lock`.

## 同梱するもの / Bundled

| コンポーネント | 版 | ライセンス | 入手元 |
|---|---|---|---|
| huashu-nuwa (女娲) skill | 2.0.2（無改変） | MIT | https://github.com/alchaincyf/nuwa-skill （`backend/nuwa-skill/LICENSE`） |
| OpenAI Codex CLI | 0.173.0 | Apache-2.0 | https://github.com/openai/codex |
| Node.js（Termux nodejs-lts） | 24.23.0 | MIT ほか | https://nodejs.org/ |
| Python（Termux python） | 3.14.10 | PSF-2.0 | https://python.org/ |
| GNU Bash | 5.3 | GPL-3.0-or-later | https://www.gnu.org/software/bash/ |
| GNU Readline | 8.3 | GPL-3.0-or-later | https://tiswww.case.edu/php/chet/readline/rltop.html |
| GNU dbm | 1.26 | GPL-3.0-or-later | https://www.gnu.org.ua/software/gdbm/ |
| GNU libiconv | 1.19.1 | LGPL-2.1-or-later | https://www.gnu.org/software/libiconv/ |
| XZ Utils (liblzma) | 5.8.5 | 0BSD / LGPL-2.1 ほか | https://tukaani.org/xz/ |
| Zstandard | 1.6.0 | BSD-3-Clause または GPL-2.0 | https://github.com/facebook/zstd |
| OpenSSL | 3.6.5 | Apache-2.0 | https://www.openssl.org/ |
| SQLite | 3.55.0 | Public Domain | https://www.sqlite.org |
| ncurses | 6.5 | MIT (X11) | https://invisible-island.net/ncurses/ |
| zlib | 1.4 | Zlib | https://www.zlib.net/ |
| bzip2 (libbz2) | 1.0.8 | bzip2 (BSD-style) | https://sourceware.org/bzip2/ |
| libffi | 3.8.3 | MIT | https://sourceware.org/libffi/ |
| Expat | 2.11.0 | MIT | https://libexpat.github.io/ |
| c-ares | 1.34.9 | MIT | https://c-ares.org/ |
| ICU | 79.1 | Unicode-3.0 | https://icu.unicode.org/ |
| LLVM libc++（Termux libc++） | 30 | Apache-2.0 WITH LLVM-exception / NCSA | https://libcxx.llvm.org/ |
| libandroid-support | 29 | Apache-2.0, MIT | https://github.com/termux/libandroid-support |
| libandroid-posix-semaphore | 0.1 | MIT | https://github.com/termux/termux-packages |
| libcrypt | 0.2 | BSD-2-Clause | https://github.com/termux/termux-packages |

Termux 版のビルド手順（パッチを含む）は https://github.com/termux/termux-packages にあります。
Termux build recipes and patches: https://github.com/termux/termux-packages

アプリの JavaScript 依存（React Native、Expo など）のライセンスは `app/package-lock.json` と `backend/package-lock.json` に記載のとおりです。

## GPL / LGPL コンポーネントのソース / Corresponding source

bash・readline・gdbm（GPL-3.0）と libiconv・liblzma・zstd（LGPL/GPL を含む）は、APK の中で独立したプログラム・ライブラリとして動き、このリポジトリのコードとは結合していません。これらの対応ソース（上流のソースと Termux のパッチ）は、GitHub Releases の各リリースに `third-party-sources-*.tar.gz` として添付します。入手できない場合は、リポジトリの Issue でお知らせください。

The corresponding source for the GPL/LGPL components (upstream source plus Termux patches) is attached to every GitHub Release as `third-party-sources-*.tar.gz`. If it is missing, please open an issue.
