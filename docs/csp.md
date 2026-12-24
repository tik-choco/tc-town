# Content Security Policy（CSP）

GitHub Pages ではレスポンスヘッダーを設定できないため、`vite-csp.ts` が本番ビルド時に `<meta http-equiv="Content-Security-Policy">` を `<meta charset>` の直後へ挿入します。インラインスクリプトの SHA-256 も自動で計算します。開発サーバーには適用しません。

| ディレクティブ | 設定と理由 |
| --- | --- |
| `script-src` | `'self'` は同一オリジンの JS、`'wasm-unsafe-eval'` は mistlib の WASM の初期化、`'sha256-…'` は初回描画前にテーマを適用するスクリプトに必要です。 |
| `object-src` | `<object>` や `<embed>` を使わないため `'none'`。 |
| `base-uri` | `<base>` を使わないため `'none'`。 |
| `worker-src` | `'self'` と `blob:`。現在の mistlib 0.7.1 は Worker を使いませんが、デプロイ時に入る新しい版が blob の Worker を使う場合に備えています。 |

LLM・音声 API やリレーの接続先は利用者の設定で変わるため、`connect-src` や `default-src` は設定していません。

## 確認方法

`npm run build` の後に `npm run preview` で開き、開発者ツールのコンソールに CSP 違反が出ないことを確認します。`new Function` やインラインのイベント属性を使う依存を加えると、本番ビルドだけで動かなくなります。
