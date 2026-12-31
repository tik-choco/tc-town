# 共有ノードでの接続確認

tc-town の接続は `@tik-choco/mistseed` 0.2.0 の共有ノードを使います。入口は `src/lib/mistClient.ts` の `getNode()` と `openRoom()` だけです。ひろば、AI Network、Vault が 1 つのノードを共有し、同じ部屋を複数の処理が開いても入室は 1 回で、最後の 1 つが閉じたときに退室します。

tc-town は相手の音声・映像を受信しません。音声通話の TTS / STT は AI の API か AI Network のデータ通信で行います。そのため、音声・映像を受信する仕組みは移行の対象にありません。

次のものは移行前と同じです。

- ノード ID: localStorage の `tc-town-mistai-node-id-v1`。mistseed は sessionStorage を読むので、ノードを使う前にこの値を写します。
- DID: localStorage の `tc-town-did-identity-v1`。
- 部屋: ひろばの `tc-town-character-catalog-v1` と、設定した AI Network の部屋 ID。
- 接続相手を探す設定: `src/lib/mistSignaling.ts`。mistseed の既定の `nostr_auto` は mistlib 0.7.1 にないため、使っていません。
- mistlib 0.7.1 と mistlib-web 0.3.0。mistseed 0.2.0 が求める mistlib-web は 0.3.1-beta.4 以降ですが、以前からの `overrides` で 0.3.0 を使います。この組み合わせで動くことを下の検査で確かめました。

## 実行方法

Node.js 22 で、リポジトリの先頭から実行します。

```sh
npm ci
npm run build
npm run test
npm ci --prefix interop/room-check
npx --prefix interop/room-check playwright-core install chromium-headless-shell
node interop/room-check/run.mjs --dist dist --out result.json
```

手元の Chromium を使うときは、`playwright-core install` の代わりに環境変数 `CHROMIUM_PATH` で実行ファイルを指定します。1 回は約 40 秒で、3 つまで同時に実行して確かめています。すべて成功すると終了コードは 0、1 つでも失敗すると 1 です。

| 引数 | 内容 |
| --- | --- |
| `--from <フォルダー>` | 先に別のビルド（以前の版）で使い始め、同じアドレスのまま `--dist` に切り替えます。 |
| `--peer-dist <フォルダー>` | 切り替えのとき、ブラウザー B だけ別のビルドにします。`--from` と一緒に使います。 |

確認すること:

1. 別プロセスの Chromium 2 つがひろばに入り、WebRTC でつながる。
2. キャラクターを 1 体ずつ双方向に公開し、相手の一覧に出て、取り込んだ内容が一致する。
3. B の会話に、A だけが持つ AI の返答が AI Network の部屋を通って届く。
4. B、A の順に再読み込みし、つなぎ直したあと、返答と新しいキャラクターがまた届く。
5. ひろばを出ても、AI Network の部屋は切れない。
6. ノード ID、DID（鍵を含む）、自分のキャラクター、会話の履歴（OPFS）が変わらない。

WebRTC は実物です。接続相手を探すリレーは `@tik-choco/mistseed` 0.4.4 の試験用（同じプロセス内）で、AI は決まった文を返す偽物です。外部には接続しません。0.4.4 はこの検査だけに使い、アプリには入りません。

## 結果（2026-12-31）

e274a0e に、この文書と同じコミットの変更を加えた状態で実行しました。Node.js 22.22.1、npm 9.2.0、Chromium headless shell 159.0.8154.6（`CHROMIUM_PATH` で指定。`playwright-core install` は実行していません）、Linux。

| コマンド | 終了コード | 結果 |
| --- | --- | --- |
| `npm ci` | 0 | |
| `npm run build`（型検査を含む） | 0 | `dist/index.html` の SHA-256 は `9bce5960…65d548f` |
| `npm run test` | 0 | 36 ファイル、446 件成功 |
| `npm ci --prefix interop/room-check` | 0 | |

| 2 ブラウザーの検査（最終のビルド） | 回数 | 結果 |
| --- | --- | --- |
| `--dist dist` | 2 | すべて成功 |
| `--dist dist --from <e274a0e のビルド>` | 2 | すべて成功 |
| `--dist dist --from <e274a0e のビルド> --peer-dist <e274a0e のビルド>` | 1 | すべて成功 |
| `--dist <e274a0e のビルド>`（比較用） | 1 | すべて成功 |

どの回も、キャラクター 4 体と AI の返答 6 件が届きました。再読み込みから返答が届くまでは約 9 秒で、移行前も同じです。

検査を作る途中に、画面のボタン名の指定を間違えて失敗した実行が 2 回あります（移行前と移行後で 1 回ずつ）。アプリの失敗ではないため、上の表には含めていません。

### 移行前からある動き

公開した直後の知らせは、相手がひろばを開いていても届かないことがあります。入室が終わるとすぐに送るため、相手との接続が間に合わないためと見ています（原因は確定していません）。相手がひろばを開き直すと、履歴の要求で届きます。検査も同じように開き直していて、その回数は結果の `plazaReopened` に出ます。

## 未確認

- 公開リレー、別回線、TURN を使う接続
- Chromium 以外のブラウザー
- 通信の切断と復帰（確認した再接続は、再読み込みと部屋の出入り）
- Vault の同期と、VRM・音声の実通信（単体テストだけ）
